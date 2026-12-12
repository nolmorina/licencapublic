/**
 * verifyLicence, verifyHistory and proveVersion against a fake chain and a fake (often lying)
 * Registry. The one rule behind every test: nothing but a genuine, current, in-force licence of
 * the Chamber may come out as `valid`, and "could not check" may never look like "authentic".
 */
import { describe, expect, it } from "vitest";
import { applyEvent, type LicencePayload } from "@/lib/licence/types";
import {
  PayloadSourceError, proveVersion, verifyHistory, verifyLicence,
  type FetchedVersion, type VerificationResult,
} from "@/lib/licence/verify";
import { digestPayload } from "@/lib/registry/canonical";
import { ChainError } from "@/lib/registry/chain";
import { parseTarId, type Address } from "@/lib/registry/tar-id";
import {
  AUTHENTIC_VERDICTS, CHAIN_ID, ISSUER_WALLET, LICENCE_ID, NOW, deployedByIssuer, OTHER_WALLET, PROFILE_ID, ROOT_ID, UNKNOWN_ID,
  altered, licencePayload, makeWorld,
} from "../helpers/fakes";

const LICENCE_CONTRACT = parseTarId(LICENCE_ID).contract;

/** Whatever the verdict, the evidence must support it. */
function expectConsistent(r: VerificationResult) {
  if ((AUTHENTIC_VERDICTS as readonly string[]).includes(r.verdict)) {
    expect(r.latest?.match, "authentic verdict without a matching current version").toBe(true);
    expect(r.trust.ownerTrusted).toBe(true);
    expect(r.trust.profileTrusted).toBe(true);
    expect(r.trust.profileVerified).toBe(true);
    expect(r.licence).not.toBeNull();
    expect(r.reason).toBe("ok");
    expect(r.latest?.version).toBe(r.totalVersions);
  } else {
    expect(r.licence, `verdict ${r.verdict} must not carry a licence`).toBeNull();
    expect(r.reason).not.toBe("ok");
  }
}

function notAuthentic(r: VerificationResult) {
  expectConsistent(r);
  expect(AUTHENTIC_VERDICTS as readonly string[]).not.toContain(r.verdict);
}

/** v1 active, v2 suspended, v3 reinstated, v4 revoked. */
function lifecycle(): LicencePayload[] {
  const v1 = licencePayload();
  const v2 = applyEvent(v1, { type: "suspended", reason: "administrative" }, new Date("2026-03-01T10:00:00Z"));
  const v3 = applyEvent(v2, { type: "reinstated" }, new Date("2026-04-01T10:00:00Z"));
  const v4 = applyEvent(v3, { type: "revoked", reason: "disciplinary_decision" }, new Date("2026-05-01T10:00:00Z"));
  return [v1, v2, v3, v4];
}

describe("the honest case", () => {
  it("a genuine licence is valid, with the evidence filled in", async () => {
    const w = makeWorld();
    const r = await verifyLicence(LICENCE_ID, w.deps());
    expect(r.verdict).toBe("valid");
    expectConsistent(r);
    expect(r.totalVersions).toBe(1);
    expect(r.contract).toBe(LICENCE_CONTRACT);
    expect(r.latest?.computed).toBe(r.latest?.onChain);
    expect(r.trust.owner).toBe(ISSUER_WALLET);
    expect(r.trust.issuerName?.en).toMatch(/Chamber of Nurses/);
    expect(r.presented).toBeNull();
  });

  it("the id spelled with 0x or in upper case names the same record", async () => {
    const w = makeWorld();
    const hex = LICENCE_ID.split(":").pop() as string;
    for (const id of [`urn:tar:eip155.${CHAIN_ID}:0x${hex}`, `urn:tar:eip155.${CHAIN_ID}:${hex.toUpperCase()}`, `urn:tar:eip155.${CHAIN_ID}:0x${hex.toUpperCase()}`]) {
      const r = await verifyLicence(id, w.deps());
      expect(r.verdict, id).toBe("valid");
      expect(r.contract).toBe(LICENCE_CONTRACT);
    }
  });

  it("a licence whose @context spells the profile id with 0x is still under the profile", async () => {
    const hex = PROFILE_ID.split(":").pop() as string;
    const w = makeWorld([licencePayload({ "@context": `urn:tar:eip155.${CHAIN_ID}:0x${hex}` })]);
    expect((await verifyLicence(LICENCE_ID, w.deps())).verdict).toBe("valid");
  });

  it("the trusted wallet may be configured in checksum case", async () => {
    const w = makeWorld();
    const r = await verifyLicence(LICENCE_ID, w.deps({ trust: [{ id: "oik", wallet: "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266" as Address, profileId: PROFILE_ID }] }));
    expect(r.verdict).toBe("valid");
  });
});

describe("a presented credential file", () => {
  const genuine = licencePayload();

  it("the genuine latest file is valid without asking the Registry for the licence", async () => {
    const w = makeWorld([genuine]);
    const r = await verifyLicence(LICENCE_ID, w.deps(), { version: 1, data: structuredClone(genuine) });
    expect(r.verdict).toBe("valid");
    expect(r.presentedSuperseded).toBe(false);
    expect(r.presented?.match).toBe(true);
    expect(w.fetchLatestCalls).not.toContain(LICENCE_ID);
    expectConsistent(r);
  });

  it("STILL verifies with keys reordered, pretty-printed, escaped, and with other number spellings", async () => {
    const w = makeWorld([genuine]);
    const reordered = Object.fromEntries(Object.entries(genuine).reverse());
    const pretty = JSON.parse(JSON.stringify(genuine, null, 8));
    const escaped = JSON.parse(JSON.stringify(genuine).replace(/ë/g, "\\u00eb").replace(/-/g, "\\u002d"));
    for (const data of [reordered, pretty, escaped]) {
      const r = await verifyLicence(LICENCE_ID, w.deps(), { version: 1, data });
      expect(r.verdict).toBe("valid");
    }
  });

  const tampers: [string, (p: Record<string, unknown>) => void][] = [
    ["holder name altered", (p) => { p.holderName = "Arbër Hoxhaj"; }],
    ["status altered", (p) => { p.status = "suspended"; }],
    ["validUntil extended", (p) => { p.validUntil = "2040-12-31"; }],
    ["validFrom altered", (p) => { p.validFrom = "2020-01-01"; }],
    ["licence number altered", (p) => { p.licenceNumber = "OIK-700002"; }],
    ["profession altered", (p) => { p.profession = "specialist_nurse"; }],
    ["@context altered to another record", (p) => { p["@context"] = ROOT_ID; }],
    ["@context spelled with 0x (same profile, other bytes)", (p) => { p["@context"] = PROFILE_ID.replace(/:([0-9a-f]{40})$/, ":0x$1"); }],
    ["@type altered", (p) => { p["@type"] = "Diploma"; }],
    ["event date altered", (p) => { (p.event as Record<string, unknown>).date = "2026-01-01T09:00:01Z"; }],
    ["event type altered", (p) => { (p.event as Record<string, unknown>).type = "renewed"; }],
    ["a field added", (p) => { p.note = "specialist"; }],
    ["an empty field added", (p) => { p[""] = ""; }],
    ["a reason added to the event", (p) => { (p.event as Record<string, unknown>).reason = "correction"; }],
    ["a field removed", (p) => { delete p.profession; }],
    ["the event removed", (p) => { delete p.event; }],
    ["a string turned into a number", (p) => { p.licenceNumber = 700001; }],
    ["a string turned into an array", (p) => { p.holderName = ["Arbër Hoxha"]; }],
    ["a value set to null", (p) => { p.status = null; }],
    ["name in NFD instead of NFC", (p) => { p.holderName = (p.holderName as string).normalize("NFD"); }],
    ["trailing space in the name", (p) => { p.holderName = `${p.holderName as string} `; }],
    ["look-alike letter in the name", (p) => { p.holderName = "Arbër Hoxh\u0430"; }],
    ["upper-case status", (p) => { p.status = "Active"; }],
  ];
  it.each(tampers)("tampered: %s", async (_name, change) => {
    const w = makeWorld([genuine]);
    const data = altered(genuine, change);
    expect(digestPayload(data).checksum).not.toBe(digestPayload(genuine).checksum);
    const r = await verifyLicence(LICENCE_ID, w.deps(), { version: 1, data });
    expect(r.verdict).toBe("tampered");
    expect(r.reason).toBe("file_mismatch");
    expect(r.presented?.match).toBe(false);
    notAuthentic(r);
  });

  it("tampered: not an object at all (null, a string, an array, the canonical text itself)", async () => {
    const w = makeWorld([genuine]);
    for (const data of [null, "active", [], [genuine], digestPayload(genuine).canonical, 1, true]) {
      const r = await verifyLicence(LICENCE_ID, w.deps(), { version: 1, data });
      expect(r.verdict).toBe("tampered");
    }
  });

  it("a file that cannot be canonicalised is not authentic (undefined, Infinity)", async () => {
    const w = makeWorld([genuine]);
    for (const data of [undefined, { ...genuine, n: Infinity }, JSON.parse('{"n":1e999}')]) notAuthentic(await verifyLicence(LICENCE_ID, w.deps(), { version: 1, data }));
  });

  it("a genuine file of ANOTHER licence presented under this id is tampered", async () => {
    const w = makeWorld([genuine]);
    const other = licencePayload({ licenceNumber: "OIK-700099", holderName: "Besa Rexhepi" });
    const otherId = `urn:tar:eip155.${CHAIN_ID}:${deployedByIssuer(7)}`;
    w.anchor(otherId, [other]);
    expect((await verifyLicence(otherId, w.deps(), { version: 1, data: other })).verdict).toBe("valid");
    expect((await verifyLicence(LICENCE_ID, w.deps(), { version: 1, data: other })).verdict).toBe("tampered");
  });

  const badVersions: [string, unknown][] = [
    ["higher than exists", 2], ["far higher than exists", 1_000_000], ["zero", 0], ["negative", -1],
    ["a fraction", 1.5], ["a fraction just above 1", 1.0000001], ["a string", "1"], ["NaN", NaN],
    ["Infinity", Infinity], ["beyond 2^53", 2 ** 53 + 2], ["null", null], ["undefined", undefined],
    ["an array", [1]], ["an object", { valueOf: () => 1 }], ["true", true],
  ];
  it.each(badVersions)("version %s: never authentic", async (_name, version) => {
    const w = makeWorld([genuine]);
    const r = await verifyLicence(LICENCE_ID, w.deps(), { version: version as number, data: structuredClone(genuine) });
    notAuthentic(r);
    expect(["tampered", "unverifiable"]).toContain(r.verdict);
  });
});

describe("an old version presented after an update or revocation", () => {
  const [v1, v2, v3, v4] = lifecycle();

  it("old active version after revocation: verdict is revoked, and the file is flagged as superseded", async () => {
    const w = makeWorld([v1, v2, v3, v4]);
    for (const [version, data] of [[1, v1], [3, v3]] as const) {
      const r = await verifyLicence(LICENCE_ID, w.deps(), { version, data });
      expect(r.verdict).toBe("revoked");
      expect(r.presentedSuperseded).toBe(true);
      expect(r.presented?.match).toBe(true);
      expect(r.latest?.version).toBe(4);
      expect(r.licence?.status).toBe("revoked");
      expectConsistent(r);
    }
  });

  it("old active version after suspension: suspended", async () => {
    const w = makeWorld([v1, v2]);
    const r = await verifyLicence(LICENCE_ID, w.deps(), { version: 1, data: v1 });
    expect(r.verdict).toBe("suspended");
    expect(r.presentedSuperseded).toBe(true);
  });

  it("old version presented under the latest version's number: tampered", async () => {
    const w = makeWorld([v1, v2, v3, v4]);
    expect((await verifyLicence(LICENCE_ID, w.deps(), { version: 4, data: v1 })).verdict).toBe("tampered");
    expect((await verifyLicence(LICENCE_ID, w.deps(), { version: 3, data: v1 })).verdict).toBe("tampered");
    expect((await verifyLicence(LICENCE_ID, w.deps(), { version: 1, data: v3 })).verdict).toBe("tampered");
  });

  it("old version + Registry down: unverifiable, never valid", async () => {
    const w = makeWorld([v1, v2, v3, v4]);
    const r = await verifyLicence(LICENCE_ID, w.deps({ fetchLatest: async () => { throw new PayloadSourceError(); } }), { version: 1, data: v1 });
    expect(r.verdict).toBe("unverifiable");
    expect(r.reason).toBe("superseded_unreadable");
    notAuthentic(r);
  });

  it("old version + a Registry that serves that old version as the latest: not authentic", async () => {
    const w = makeWorld([v1, v2, v3, v4]);
    for (const n of [1, 3]) {
      const lying = w.deps({ fetchLatest: (id) => (id === LICENCE_ID ? w.honestVersion(id, n) : w.honestLatest(id)) });
      const r = await verifyLicence(LICENCE_ID, lying, { version: n, data: [v1, v2, v3, v4][n - 1] });
      expect(r.verdict).toBe("unverifiable");
      expect(r.reason).toBe("registry_behind");
      notAuthentic(r);
    }
  });

  it("old version + a Registry that relabels the old payload as version 4: tampered", async () => {
    const w = makeWorld([v1, v2, v3, v4]);
    const lying = w.deps({
      fetchLatest: async (id) => (id === LICENCE_ID ? { version: 4, data: v3, checksum: digestPayload(v3).checksum } : w.honestLatest(id)),
    });
    const r = await verifyLicence(LICENCE_ID, lying, { version: 3, data: v3 });
    expect(r.verdict).toBe("tampered");
    expect(r.reason).toBe("registry_mismatch");
  });

  it("a renewal supersedes the old file but the licence stays valid, shown with the new date", async () => {
    const renewed = applyEvent(v1, { type: "renewed", validUntil: "2035-12-31" }, NOW);
    const w = makeWorld([v1, renewed]);
    const r = await verifyLicence(LICENCE_ID, w.deps(), { version: 1, data: v1 });
    expect(r.verdict).toBe("valid");
    expect(r.presentedSuperseded).toBe(true);
    expect(r.licence?.validUntil).toBe("2035-12-31");
  });
});

describe("a Registry that lies", () => {
  const [v1, v2, v3, v4] = lifecycle();
  const onlyLicence = (w: ReturnType<typeof makeWorld>, answer: (id: string) => Promise<FetchedVersion | null>) =>
    w.deps({ fetchLatest: (id) => (id === LICENCE_ID ? answer(id) : w.honestLatest(id)) });

  it("serves an old version as the latest (revocation hidden)", async () => {
    const w = makeWorld([v1, v2, v3, v4]);
    for (const n of [1, 2, 3]) {
      const r = await verifyLicence(LICENCE_ID, onlyLicence(w, (id) => w.honestVersion(id, n)));
      expect(r.verdict).toBe("unverifiable");
      expect(r.reason).toBe("registry_behind");
      notAuthentic(r);
    }
  });

  it("serves an old payload under the latest version number", async () => {
    const w = makeWorld([v1, v2, v3, v4]);
    const r = await verifyLicence(LICENCE_ID, onlyLicence(w, async () => ({ version: 4, data: v1, checksum: digestPayload(v1).checksum })));
    expect(r.verdict).toBe("tampered");
    notAuthentic(r);
  });

  it("serves an altered payload with a matching checksum of its own", async () => {
    const w = makeWorld([v1, v2, v3, v4]);
    const forged = { ...v4, status: "active", event: v3.event };
    const r = await verifyLicence(LICENCE_ID, onlyLicence(w, async () => ({ version: 4, data: forged, checksum: digestPayload(forged).checksum })));
    expect(r.verdict).toBe("tampered");
    expect(r.reason).toBe("registry_mismatch");
    expect(r.latest?.registryClaim).toBe(r.latest?.computed); // the claim agrees with the forgery...
    expect(r.latest?.onChain).not.toBe(r.latest?.computed);   // ...the chain does not
    notAuthentic(r);
  });

  it("serves the genuine payload but claims a wrong checksum: the claim is ignored", async () => {
    const w = makeWorld([v1]);
    const r = await verifyLicence(LICENCE_ID, onlyLicence(w, async () => ({ version: 1, data: v1, checksum: `0x${"0".repeat(64)}` })));
    expect(r.verdict).toBe("valid");
  });

  it("answers 404 for a record the chain has", async () => {
    const w = makeWorld([v1]);
    const r = await verifyLicence(LICENCE_ID, onlyLicence(w, async () => null));
    expect(r.verdict).toBe("unverifiable");
    expect(r.totalVersions).toBe(1);
    notAuthentic(r);
  });

  it("returns a newer version than the chain has", async () => {
    const w = makeWorld([v1]);
    for (const version of [2, 3, 1_000]) {
      const r = await verifyLicence(LICENCE_ID, onlyLicence(w, async () => ({ version, data: v1, checksum: digestPayload(v1).checksum })));
      expect(r.verdict).toBe("unverifiable");
      notAuthentic(r);
    }
  });

  it("returns a version number that is not a whole number (string, fraction, NaN, null, 0, negative)", async () => {
    const w = makeWorld([v1]);
    for (const version of ["1", 1.5, NaN, null, 0, -1, undefined, [1], Infinity]) {
      const r = await verifyLicence(LICENCE_ID, onlyLicence(w, async () => ({ version: version as number, data: v1, checksum: null })));
      notAuthentic(r);
    }
  });

  it("is unreachable (throws PayloadSourceError, or anything else)", async () => {
    const w = makeWorld([v1]);
    for (const error of [new PayloadSourceError(), new TypeError("fetch failed"), "boom", null]) {
      const r = await verifyLicence(LICENCE_ID, onlyLicence(w, async () => { throw error; }));
      expect(r.verdict).toBe("unverifiable");
      expect(r.reason).toBe("registry_unreachable");
      notAuthentic(r);
    }
  });

  it("returns junk instead of a version (null data, a string, a number)", async () => {
    const w = makeWorld([v1]);
    for (const data of [null, "x", 1, [], {}]) {
      const r = await verifyLicence(LICENCE_ID, onlyLicence(w, async () => ({ version: 1, data, checksum: null })));
      expect(r.verdict).toBe("tampered");
    }
    notAuthentic(await verifyLicence(LICENCE_ID, onlyLicence(w, async () => ({}) as FetchedVersion)));
    notAuthentic(await verifyLicence(LICENCE_ID, onlyLicence(w, async () => "junk" as unknown as FetchedVersion)));
  });

  it("serves another genuine licence's payload for this id", async () => {
    const w = makeWorld([v1, v4]);
    const other = licencePayload({ licenceNumber: "OIK-700099" });
    w.anchor(UNKNOWN_ID, [other]);
    const r = await verifyLicence(LICENCE_ID, onlyLicence(w, () => w.honestLatest(UNKNOWN_ID)));
    notAuthentic(r);
    const r2 = await verifyLicence(LICENCE_ID, onlyLicence(w, async () => ({ version: 2, data: other, checksum: null })));
    expect(r2.verdict).toBe("tampered");
  });
});

describe("the chain", () => {
  it("unreachable RPC at the first call: unverifiable, with nothing claimed", async () => {
    const w = makeWorld();
    w.chain.fail.chainId = new ChainError("rpc_unreachable", "down");
    const r = await verifyLicence(LICENCE_ID, w.deps());
    expect(r.verdict).toBe("unverifiable");
    expect(r.reason).toBe("rpc_unreachable");
    expect(r.latest).toBeNull();
    expect(r.totalVersions).toBeNull();
    notAuthentic(r);
  });

  it("RPC fails later (state, checksum), with or without a presented file", async () => {
    for (const where of ["state", "checksum"] as const) {
      for (const failure of ["rpc_unreachable", "unexpected", "wrong_chain"] as const) {
        const w = makeWorld();
        w.chain.fail[where] = new ChainError(failure, "x");
        notAuthentic(await verifyLicence(LICENCE_ID, w.deps()));
        const r = await verifyLicence(LICENCE_ID, w.deps(), { version: 1, data: licencePayload() });
        notAuthentic(r);
        expect(r.verdict).toBe("unverifiable");
      }
    }
  });

  it("the chain reader throws something that is not a ChainError", async () => {
    for (const where of ["chainId", "state", "checksum"] as const) {
      const w = makeWorld();
      w.chain.fail[where] = new TypeError("Cannot read properties of undefined");
      const r = await verifyLicence(LICENCE_ID, w.deps());
      expect(r.verdict).toBe("unverifiable");
      notAuthentic(r);
    }
  });

  it("an RPC answering for a different chain id", async () => {
    const w = makeWorld();
    w.chain.id = 1;
    const r = await verifyLicence(LICENCE_ID, w.deps());
    expect(r.verdict).toBe("unverifiable");
    expect(r.reason).toBe("wrong_chain");
    expect(w.chain.calls.state).toBe(0); // nothing is read from the wrong chain
    notAuthentic(r);
  });

  it("an id that names another chain, although the same contract exists here", async () => {
    const w = makeWorld();
    for (const chain of [1, 127823, 313370, 3133]) {
      const id = LICENCE_ID.replace(`eip155.${CHAIN_ID}`, `eip155.${chain}`);
      const r = await verifyLicence(id, w.deps());
      expect(r.verdict).toBe("unverifiable");
      expect(r.reason).toBe("wrong_chain");
      expect(w.chain.calls.chainId).toBe(0);
      notAuthentic(r);
    }
  });

  it("a verifier configured for another chain than the id and the node", async () => {
    const w = makeWorld();
    notAuthentic(await verifyLicence(LICENCE_ID, w.deps({ chainId: 127823 })));
  });

  it("no contract at the address: not found, even if a Registry serves a perfect-looking licence", async () => {
    const w = makeWorld();
    const lying = w.deps({ fetchLatest: (id) => (id === UNKNOWN_ID ? w.honestLatest(LICENCE_ID) : w.honestLatest(id)) });
    const r = await verifyLicence(UNKNOWN_ID, lying);
    expect(r.verdict).toBe("not_found");
    expect(r.reason).toBe("no_contract");
    notAuthentic(r);
    const withFile = await verifyLicence(UNKNOWN_ID, lying, { version: 1, data: licencePayload() });
    expect(withFile.verdict).toBe("not_found");
  });

  it("a contract with zero versions", async () => {
    const w = makeWorld();
    w.chain.contracts.set(parseTarId(UNKNOWN_ID).contract, { owner: ISSUER_WALLET, checksums: [] });
    const lying = w.deps({ fetchLatest: (id) => (id === UNKNOWN_ID ? w.honestLatest(LICENCE_ID) : w.honestLatest(id)) });
    notAuthentic(await verifyLicence(UNKNOWN_ID, lying));
    notAuthentic(await verifyLicence(UNKNOWN_ID, lying, { version: 1, data: licencePayload() }));
  });

  it("a contract owned by another wallet: untrusted, although the hash matches", async () => {
    const w = makeWorld();
    w.anchor(LICENCE_ID, [licencePayload()], OTHER_WALLET);
    const r = await verifyLicence(LICENCE_ID, w.deps());
    expect(r.verdict).toBe("untrusted");
    expect(r.reason).toBe("unknown_issuer");
    expect(r.latest?.match).toBe(true);
    expect(r.trust.owner).toBe(OTHER_WALLET);
    notAuthentic(r);
    const withFile = await verifyLicence(LICENCE_ID, w.deps(), { version: 1, data: licencePayload() });
    expect(withFile.verdict).toBe("untrusted");
  });

  it("owner differs from the trusted wallet in one hex digit, or is the zero address", async () => {
    for (const owner of [`${ISSUER_WALLET.slice(0, -1)}7`, `0x${"0".repeat(40)}`, "", "0x"]) {
      const w = makeWorld();
      w.anchor(LICENCE_ID, [licencePayload()], owner);
      expect((await verifyLicence(LICENCE_ID, w.deps())).verdict).toBe("untrusted");
    }
  });
});

describe("the profile as trust anchor", () => {
  it("@context is a different profile (a genuine TAR of the Chamber that is not the licence profile)", async () => {
    const w = makeWorld([licencePayload({ "@context": ROOT_ID })]);
    const r = await verifyLicence(LICENCE_ID, w.deps());
    expect(r.verdict).toBe("untrusted");
    expect(r.reason).toBe("unknown_profile");
    notAuthentic(r);
  });

  it("@context is an attacker's own copy of the profile", async () => {
    const w = makeWorld();
    w.anchor(UNKNOWN_ID, [w.profile], OTHER_WALLET);
    w.anchor(LICENCE_ID, [licencePayload({ "@context": UNKNOWN_ID })]);
    expect((await verifyLicence(LICENCE_ID, w.deps())).reason).toBe("unknown_profile");
  });

  it("@context is not a string (array, object, missing, null), or names the profile on another chain", async () => {
    for (const ctx of [[PROFILE_ID], { "@id": PROFILE_ID }, undefined, null, PROFILE_ID.replace("31337", "1"), `${PROFILE_ID} `, ""]) {
      const payload = { ...licencePayload(), "@context": ctx };
      const w = makeWorld([payload]);
      const r = await verifyLicence(LICENCE_ID, w.deps());
      expect(r.verdict).toBe("untrusted");
      expect(r.reason).toBe("unknown_profile");
    }
  });

  it("no profile configured at all (before seeding): nothing can be valid", async () => {
    const w = makeWorld();
    for (const profileId of [null, "", "garbage"]) {
      const r = await verifyLicence(LICENCE_ID, w.deps({ trust: [{ id: "oik", wallet: ISSUER_WALLET, profileId }] }));
      expect(r.verdict).toBe("untrusted");
      notAuthentic(r);
    }
  });

  it("the profile fails its own check: content altered in the Registry", async () => {
    const w = makeWorld();
    const forged = altered(w.profile, (p) => { (p["schema:organization"] as Record<string, unknown>)["schema:name"] = { sq: "X", en: "Evil Chamber" }; });
    const deps = w.deps({ fetchLatest: async (id) => (id === PROFILE_ID ? { version: 1, data: forged, checksum: digestPayload(forged).checksum } : w.honestLatest(id)) });
    const r = await verifyLicence(LICENCE_ID, deps);
    expect(r.verdict).toBe("untrusted");
    expect(r.reason).toBe("profile_unverified");
    expect(r.trust.profileVerified).toBe(false);
    expect(r.trust.issuerName).toBeNull();
    notAuthentic(r);
  });

  it("the profile fails its own check: anchored by another wallet", async () => {
    const w = makeWorld();
    w.anchor(PROFILE_ID, [w.profile], OTHER_WALLET);
    expect((await verifyLicence(LICENCE_ID, w.deps())).reason).toBe("profile_unverified");
  });

  it("the profile fails its own check: it names another wallet as the organisation's key", async () => {
    const w = makeWorld();
    const other = altered(w.profile, (p) => {
      ((p["schema:organization"] as Record<string, unknown>)["tar:organization_key"] as Record<string, unknown>)["tar:public_key"] = `did:pkh:eip155:${CHAIN_ID}:${OTHER_WALLET}`;
    });
    w.anchor(PROFILE_ID, [other]);
    expect((await verifyLicence(LICENCE_ID, w.deps())).reason).toBe("profile_unverified");
  });

  it("a node that contradicts itself (state read, then 'no contract' for a checksum): unverifiable, not not_found", async () => {
    const w = makeWorld();
    const chain = Object.assign(Object.create(w.chain), {
      checksum: async () => { throw new ChainError("no_contract", "No contract at this address"); },
    });
    const r = await verifyLicence(LICENCE_ID, w.deps({ chain }));
    expect(r.verdict).toBe("unverifiable");
  });

  it("the profile fails its own check: its key names the right wallet on ANOTHER chain", async () => {
    const w = makeWorld();
    const other = altered(w.profile, (p) => {
      ((p["schema:organization"] as Record<string, unknown>)["tar:organization_key"] as Record<string, unknown>)["tar:public_key"] = `did:pkh:eip155:1:${ISSUER_WALLET}`;
    });
    w.anchor(PROFILE_ID, [other]);
    expect((await verifyLicence(LICENCE_ID, w.deps())).reason).toBe("profile_unverified");
  });

  it("the profile fails its own check: the Registry serves an old version of it", async () => {
    const w = makeWorld();
    w.anchor(PROFILE_ID, [w.profile, { ...w.profile, "schema:title": "v2" }]);
    const deps = w.deps({ fetchLatest: (id) => (id === PROFILE_ID ? w.honestVersion(id, 1) : w.honestLatest(id)) });
    // A Registry lagging behind the chain on the profile is "could not check", never authentic.
    const r = await verifyLicence(LICENCE_ID, deps);
    expect(r.verdict).toBe("unverifiable");
    expect(r.reason).toBe("profile_unreadable");
  });

  it("the profile fails its own check: it is not shaped like the profile (the root schema anchored there)", async () => {
    const w = makeWorld();
    w.anchor(PROFILE_ID, [w.store.get(ROOT_ID)?.[0]]);
    expect((await verifyLicence(LICENCE_ID, w.deps())).reason).toBe("profile_unverified");
  });

  it("the chain goes down during the profile check: unverifiable", async () => {
    const w = makeWorld();
    const original = w.chain.state.bind(w.chain);
    w.chain.state = async (contract) => {
      if (contract === parseTarId(PROFILE_ID).contract) throw new ChainError("rpc_unreachable", "down");
      return original(contract);
    };
    const r = await verifyLicence(LICENCE_ID, w.deps());
    expect(r.verdict).toBe("unverifiable");
    notAuthentic(r);
  });

  it("the root schema and the profile, presented as if they were licences, are not authentic licences", async () => {
    const w = makeWorld();
    for (const id of [ROOT_ID, PROFILE_ID]) {
      const r = await verifyLicence(id, w.deps());
      expect(r.verdict).toBe("untrusted");
      expect(r.latest?.match).toBe(true); // genuine records, anchored by the Chamber...
      expect(r.trust.ownerTrusted).toBe(true);
      notAuthentic(r); // ...but not licences
      const withFile = await verifyLicence(id, w.deps(), { version: 1, data: w.store.get(id)?.[0] });
      expect(withFile.verdict).toBe("untrusted");
    }
  });

  it("a genuine record under the profile that is not shaped like a licence", async () => {
    const shapes: unknown[] = [
      { "@context": PROFILE_ID },
      { ...licencePayload(), extra: 1 },
      { ...licencePayload(), status: "valid" },
      { ...licencePayload(), "@type": "Diploma" },
      { ...licencePayload(), validUntil: "31.12.2030" },
      { ...licencePayload(), licenceNumber: "OIK-70000" },
      { ...licencePayload(), holderName: "<script>alert(1)</script>" },
      { ...licencePayload(), event: { type: "issued", date: "2026-01-01" } },
    ];
    for (const payload of shapes) {
      const w = makeWorld([payload]);
      const r = await verifyLicence(LICENCE_ID, w.deps());
      expect(r.verdict, JSON.stringify(payload)).toBe("untrusted");
      expect(r.reason).toBe("not_a_licence");
      notAuthentic(r);
    }
  });
});

describe("BUG: 'could not check' reported as 'not issued by the Chamber'", () => {
  it("genuine latest file presented while the Registry is down must not be called untrusted", async () => {
    // verify.ts says "A file that is itself the latest version needs no Registry at all", but the
    // profile check fetches the profile from the Registry; when that fails the verdict becomes
    // `untrusted / profile_unverified`: a genuine licence of the Chamber is reported as not the
    // Chamber's, when in truth the check could not be completed.
    const w = makeWorld();
    const deps = w.deps({ fetchLatest: async () => { throw new PayloadSourceError(); } });
    const r = await verifyLicence(LICENCE_ID, deps, { version: 1, data: licencePayload() });
    expect(r.presented?.match).toBe(true);
    expect(r.verdict).not.toBe("untrusted");
    expect(["valid", "unverifiable"]).toContain(r.verdict);
  });

  it("Registry fails only when asked for the profile: unverifiable, not untrusted", async () => {
    const w = makeWorld();
    const deps = w.deps({ fetchLatest: async (id) => { if (id === PROFILE_ID) throw new PayloadSourceError(); return w.honestLatest(id); } });
    const r = await verifyLicence(LICENCE_ID, deps);
    expect(r.verdict).toBe("unverifiable");
  });

  it("Registry answers 404 for the profile the chain has: unverifiable, not untrusted", async () => {
    const w = makeWorld();
    const deps = w.deps({ fetchLatest: async (id) => (id === PROFILE_ID ? null : w.honestLatest(id)) });
    const r = await verifyLicence(LICENCE_ID, deps);
    expect(r.verdict).toBe("unverifiable");
  });
});

describe("ids", () => {
  it("garbage ids are 'not found' without touching the chain or the Registry", async () => {
    const w = makeWorld();
    for (const id of ["", "x", `${LICENCE_ID}:1`, `${LICENCE_ID} `, `${LICENCE_ID}\n`, `${LICENCE_ID}/../${PROFILE_ID}`, "OIK-700001", "urn:tar:eip155.31337:0x0x" + "0".repeat(40)]) {
      const r = await verifyLicence(id, w.deps());
      expect(r.verdict).toBe("not_found");
      expect(r.reason).toBe("invalid_id");
      notAuthentic(r);
    }
    expect(w.chain.calls.chainId).toBe(0);
    expect(w.fetchLatestCalls).toEqual([]);
  });

  it("a non-string id does not throw and is not authentic", async () => {
    const w = makeWorld();
    for (const id of [null, undefined, 1, {}, [LICENCE_ID]]) notAuthentic(await verifyLicence(id as unknown as string, w.deps()));
  });
});

describe("licence logic in the verdict", () => {
  const at = (iso: string) => ({ now: () => new Date(iso) });

  it("expired: the day after validUntil; valid on the day of expiry itself (Kosovo dates, UTC+1 in winter)", async () => {
    const w = makeWorld([licencePayload({ validUntil: "2026-11-24" })]);
    expect((await verifyLicence(LICENCE_ID, w.deps(at("2026-11-23T22:59:59Z")))).verdict).toBe("valid");
    expect((await verifyLicence(LICENCE_ID, w.deps(at("2026-11-23T23:00:00Z")))).verdict).toBe("valid");
    expect((await verifyLicence(LICENCE_ID, w.deps(at("2026-11-24T22:59:59Z")))).verdict).toBe("valid");
    const after = await verifyLicence(LICENCE_ID, w.deps(at("2026-11-24T23:00:00Z")));
    expect(after.verdict).toBe("expired");
    expect(after.licence?.validUntil).toBe("2026-11-24");
    expectConsistent(after);
  });

  it("suspended and revoked win over expired; revoked wins over everything", async () => {
    const past = { validUntil: "2020-01-01", validFrom: "2019-01-01" };
    expect((await verifyLicence(LICENCE_ID, makeWorld([licencePayload({ ...past })]).deps())).verdict).toBe("expired");
    expect((await verifyLicence(LICENCE_ID, makeWorld([licencePayload({ ...past, status: "suspended" })]).deps())).verdict).toBe("suspended");
    expect((await verifyLicence(LICENCE_ID, makeWorld([licencePayload({ ...past, status: "revoked" })]).deps())).verdict).toBe("revoked");
    expect((await verifyLicence(LICENCE_ID, makeWorld([licencePayload({ status: "revoked" })]).deps())).verdict).toBe("revoked");
  });

  it("BUG: a licence whose validFrom is in the future is not in force today and must not be 'valid'", async () => {
    // `valid` is documented as "authentic, issued by the Chamber, in force today". The issuing form
    // accepts any validFrom, and the verdict never looks at it.
    const w = makeWorld([licencePayload({ validFrom: "2027-06-01", validUntil: "2032-05-31" })]);
    const r = await verifyLicence(LICENCE_ID, w.deps()); // today is 2026-11-24
    expect(r.verdict).not.toBe("valid");
  });

  it("BUG: the licence shown is exactly the content that was hashed", async () => {
    // licencePayloadSchema trims holderName, so a record anchored with surrounding whitespace is
    // displayed with a different name than the bytes that were verified.
    const anchored = licencePayload({ holderName: "Arbër Hoxha " });
    const w = makeWorld([anchored]);
    const r = await verifyLicence(LICENCE_ID, w.deps());
    if (r.licence) expect(r.licence).toEqual(r.latest?.payload);
    else expect(r.verdict).toBe("untrusted");
  });
});

describe("proveVersion", () => {
  it("compares with the version asked for, counting from 1", async () => {
    const [v1, v2] = lifecycle();
    const w = makeWorld([v1, v2]);
    expect((await proveVersion(w.chain, LICENCE_CONTRACT, 1, v1)).match).toBe(true);
    expect((await proveVersion(w.chain, LICENCE_CONTRACT, 2, v2)).match).toBe(true);
    expect((await proveVersion(w.chain, LICENCE_CONTRACT, 2, v1)).match).toBe(false);
    expect((await proveVersion(w.chain, LICENCE_CONTRACT, 1, v2)).match).toBe(false);
  });

  it("the Registry's claim is recorded lower-case but plays no part in the match", async () => {
    const v1 = licencePayload();
    const w = makeWorld([v1]);
    const forged = { ...v1, status: "revoked" };
    const proof = await proveVersion(w.chain, LICENCE_CONTRACT, 1, forged, digestPayload(forged).checksum.toUpperCase());
    expect(proof.registryClaim).toBe(digestPayload(forged).checksum);
    expect(proof.match).toBe(false);
    const honest = await proveVersion(w.chain, LICENCE_CONTRACT, 1, v1, "0xWRONG");
    expect(honest.match).toBe(true);
  });

  it("rejects (does not resolve) when the version does not exist or the chain is down", async () => {
    const w = makeWorld();
    for (const version of [0, 2, -1, 1.5, NaN]) await expect(proveVersion(w.chain, LICENCE_CONTRACT, version, licencePayload())).rejects.toBeInstanceOf(ChainError);
    await expect(proveVersion(w.chain, parseTarId(UNKNOWN_ID).contract, 1, licencePayload())).rejects.toMatchObject({ failure: "no_contract" });
    w.chain.fail.checksum = new ChainError("rpc_unreachable", "down");
    await expect(proveVersion(w.chain, LICENCE_CONTRACT, 1, licencePayload())).rejects.toMatchObject({ failure: "rpc_unreachable" });
  });
});

describe("verifyHistory", () => {
  const versions = lifecycle();

  it("every genuine version matches and is read as a licence", async () => {
    const w = makeWorld(versions);
    const history = await verifyHistory(LICENCE_ID, w.chain, w.honestVersion);
    expect(history.map((e) => e.proof.version)).toEqual([1, 2, 3, 4]);
    expect(history.every((e) => e.proof.match)).toBe(true);
    expect(history.map((e) => e.licence?.status)).toEqual(["active", "suspended", "active", "revoked"]);
  });

  it("the number of versions comes from the chain, not from the Registry", async () => {
    const w = makeWorld(versions);
    const asked: number[] = [];
    await verifyHistory(LICENCE_ID, w.chain, async (id, n) => { asked.push(n); return w.honestVersion(id, n); });
    expect(asked.sort()).toEqual([1, 2, 3, 4]);
  });

  it("an altered, swapped or missing version is shown as not matching and carries no licence", async () => {
    const w = makeWorld(versions);
    const history = await verifyHistory(LICENCE_ID, w.chain, async (id, n) => {
      if (n === 2) return { version: 2, data: { ...versions[1], status: "active" }, checksum: null }; // suspension rewritten
      if (n === 3) return w.honestVersion(id, 1); // another version served in its place
      if (n === 4) return null; // revocation withheld
      return w.honestVersion(id, n);
    });
    expect(history.map((e) => e.proof.match)).toEqual([true, false, false, false]);
    expect(history.slice(1).every((e) => e.licence === null)).toBe(true);
    expect(history[3].proof.onChain).toBe(digestPayload(versions[3]).checksum); // the chain still shows it exists
    expect(history).toHaveLength(4);
  });

  it("rejects when the chain cannot be read, when there is no contract, and for a bad id", async () => {
    const w = makeWorld(versions);
    await expect(verifyHistory(UNKNOWN_ID, w.chain, w.honestVersion)).rejects.toMatchObject({ failure: "no_contract" });
    await expect(verifyHistory("garbage", w.chain, w.honestVersion)).rejects.toThrow();
    w.chain.fail.state = new ChainError("rpc_unreachable", "down");
    await expect(verifyHistory(LICENCE_ID, w.chain, w.honestVersion)).rejects.toMatchObject({ failure: "rpc_unreachable" });
  });

  it("rejects when the Registry is down, rather than showing an empty or partial history as complete", async () => {
    const w = makeWorld(versions);
    await expect(verifyHistory(LICENCE_ID, w.chain, async () => { throw new PayloadSourceError(); })).rejects.toBeInstanceOf(PayloadSourceError);
  });
});

describe("exhaustive: no combination of lies yields an authentic verdict for a forged status", () => {
  it("revoked licence, every (served version, served data, presented version, presented data) combination", async () => {
    const versions = lifecycle();
    const w = makeWorld(versions);
    const forged = { ...versions[3], status: "active" };
    const candidates: unknown[] = [...versions, forged];
    const servedVersions = [1, 2, 3, 4, 5];
    let checked = 0;
    for (const servedVersion of servedVersions) {
      for (const servedData of candidates) {
        const deps = w.deps({
          fetchLatest: async (id) => (id === LICENCE_ID
            ? { version: servedVersion, data: servedData, checksum: digestPayload(servedData).checksum }
            : w.honestLatest(id)),
        });
        const presentations: ({ version: number; data: unknown } | undefined)[] = [undefined];
        for (const pv of [1, 2, 3, 4, 5]) for (const pd of candidates) presentations.push({ version: pv, data: pd });
        for (const presented of presentations) {
          const r = await verifyLicence(LICENCE_ID, deps, presented);
          checked += 1;
          expectConsistent(r);
          expect(["valid", "expired", "suspended"], `served v${servedVersion}, presented ${JSON.stringify(presented?.version)}`).not.toContain(r.verdict);
          if (r.verdict === "revoked") expect(r.licence).toEqual(versions[3]);
        }
      }
    }
    expect(checked).toBe(5 * 5 * 26);
  });
});

describe("a look-alike contract that claims the Chamber as its owner", () => {
  // Anyone can deploy a contract whose owner() answers with the Chamber's wallet and whose
  // getChecksum() answers with the hash of a forged licence. Its address cannot be one that the
  // Chamber's wallet produces, and that is what the verifier checks.
  it("is not the Chamber's: presented file, link, every version", async () => {
    const w = makeWorld();
    const forged = licencePayload({ licenceNumber: "OIK-700666", holderName: "Rreme Falsi" });
    w.anchor(UNKNOWN_ID, [forged], ISSUER_WALLET); // owner() lies; the address is the attacker's
    for (const presented of [{ version: 1, data: forged }, undefined]) {
      const r = await verifyLicence(UNKNOWN_ID, w.deps(), presented);
      expect(r.verdict).toBe("untrusted");
      expect(r.reason).toBe("unknown_issuer");
      expect(r.trust.deployedAtNonce).toBeNull();
      expect(r.licence).toBeNull();
    }
  });

  it("an address the wallet has not reached yet (a future nonce) does not count", async () => {
    const w = makeWorld();
    const future = `urn:tar:eip155.${CHAIN_ID}:${deployedByIssuer(10_000)}`;
    w.anchor(future, [licencePayload()], ISSUER_WALLET);
    expect((await verifyLicence(future, w.deps(), { version: 1, data: licencePayload() })).verdict).toBe("untrusted");
  });

  it("a genuine record reports which of the wallet's transactions deployed it", async () => {
    const w = makeWorld();
    const r = await verifyLicence(LICENCE_ID, w.deps());
    expect(r.verdict).toBe("valid");
    expect(r.trust.deployedAtNonce).toBe(2);
  });
});
