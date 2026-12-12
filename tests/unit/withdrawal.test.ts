/**
 * Withdrawal from public view: the notice's shape, and verifyLicence with notices that are genuine,
 * foreign, look-alike, altered, misdirected, hidden or invented. The rules under test:
 *  - a record is `withdrawn` only on a notice verified exactly like a licence (same Chamber wallet as
 *    the licence's contract, content matching its own contract, naming exactly this licence);
 *  - any other notice is ignored: it can neither hide a licence nor make one look valid;
 *  - the notice is checked BEFORE the content, so an erased record (a tombstone) of a withdrawn
 *    licence is `withdrawn`, while a tombstone without a verified notice is a lying Registry
 *    (`tampered`, as before).
 */
import { describe, expect, it } from "vitest";
import { applyEvent } from "@/lib/licence/types";
import {
  PayloadSourceError, WithdrawnRecordError, verifyHistory, verifyLicence, verifyWithdrawalNotice,
  type FetchedNotice, type VerificationResult,
} from "@/lib/licence/verify";
import {
  WITHDRAWAL_CATEGORIES, buildWithdrawalPayload, isTombstone, tombstoneFor, withdrawalInputSchema, withdrawalPayloadSchema,
  type WithdrawalPayload,
} from "@/lib/licence/withdrawal";
import { getContractAddress } from "viem";
import { ChainError } from "@/lib/registry/chain";
import { parseTarId } from "@/lib/registry/tar-id";
import {
  AUTHENTIC_VERDICTS, CHAIN_ID, DOCTORS_ROOT_ID, DOCTORS_WALLET, ISSUER_WALLET, LICENCE_ID, MEDICAL_LICENCE_ID, OTHER_WALLET, PROFILE_ID,
  ROOT_ID, TRUST, altered, deployedByDoctors, deployedByIssuer, licencePayload, makeWorld, medicalPayload, type World,
} from "../helpers/fakes";

const AT = new Date("2026-11-20T10:00:00Z");
/** The nurses' notice lands at the wallet's 10th deployment; the doctors' at theirs. */
const NOTICE_ID = `urn:tar:eip155.${CHAIN_ID}:${deployedByIssuer(10)}`;
const DOCTORS_NOTICE_ID = `urn:tar:eip155.${CHAIN_ID}:${deployedByDoctors(10)}`;
/** A contract no chamber wallet deployed, whatever owner() it claims. */
const LOOKALIKE_ID = `urn:tar:eip155.${CHAIN_ID}:${"5a".repeat(20)}`;
/** A contract OTHER_WALLET deployed. */
const FOREIGN_ID = `urn:tar:eip155.${CHAIN_ID}:${getContractAddress({ from: OTHER_WALLET, nonce: BigInt(0) }).slice(2).toLowerCase()}`;

const notice = (over: Partial<WithdrawalPayload> = {}, licence = LICENCE_ID, root = ROOT_ID): WithdrawalPayload =>
  ({ ...buildWithdrawalPayload(root, licence, "court_order", AT), ...over });

/** Anchor a notice in the world and let the honest Registry hand it out for `licence`. */
function withNotice(w: World, id: string, payloads: unknown[], owner: string = ISSUER_WALLET, licence = LICENCE_ID) {
  w.anchor(id, payloads, owner);
  w.notices.set(licence, id);
}

/** The honest Registry, after erasure: every stored version of the licence is a tombstone. */
function erase(w: World, id: string, noticeId: string) {
  const versions = w.store.get(id) as unknown[];
  w.store.set(id, versions.map(() => tombstoneFor(noticeId)));
}

function notShown(r: VerificationResult) {
  expect(r.licence).toBeNull();
  expect(r.latest).toBeNull();
  expect(r.presented).toBeNull();
}

function ignoredNoticeAndValid(r: VerificationResult) {
  expect(r.verdict).toBe("valid");
  expect(r.withdrawal).toBeNull();
}

describe("the notice's shape", () => {
  it("a built notice is a notice and holds no personal data", () => {
    const n = notice();
    expect(withdrawalPayloadSchema.parse(n)).toEqual(n);
    expect(Object.keys(n).sort()).toEqual(["@context", "@type", "category", "date", "licence"]);
    expect(n).toMatchObject({ "@type": "LicenceWithdrawal", licence: LICENCE_ID, "@context": ROOT_ID, date: "2026-11-20T10:00:00Z" });
  });

  it("anything more, less or different is not a notice", () => {
    const bad: [string, unknown][] = [
      ["a licence number", { ...notice(), licenceNumber: "OIK-700001" }],
      ["a name", { ...notice(), holderName: "Arbër Hoxha" }],
      ["another type", { ...notice(), "@type": "NursingLicence" }],
      ["an unknown category", { ...notice(), category: "holder_request" }],
      ["no category", altered(notice(), (p) => { delete p.category; })],
      ["a licence that is not a TAR id", { ...notice(), licence: "OIK-700001" }],
      ["a @context that is not a TAR id", { ...notice(), "@context": "https://example.org/" }],
      ["a date with milliseconds", { ...notice(), date: "2026-11-20T10:00:00.000Z" }],
      ["a date only", { ...notice(), date: "2026-11-20" }],
    ];
    for (const [what, value] of bad) expect(withdrawalPayloadSchema.safeParse(value).success, what).toBe(false);
  });

  it("the office's input is a category only", () => {
    for (const category of WITHDRAWAL_CATEGORIES) expect(withdrawalInputSchema.parse({ category })).toEqual({ category });
    expect(withdrawalInputSchema.safeParse({ category: "court_order", licence: LICENCE_ID }).success).toBe(false);
    expect(withdrawalInputSchema.safeParse({}).success).toBe(false);
  });

  it("a tombstone names the notice and nothing else", () => {
    expect(tombstoneFor(NOTICE_ID)).toEqual({ withdrawn: NOTICE_ID });
    expect(isTombstone(tombstoneFor(NOTICE_ID))).toBe(true);
    expect(isTombstone({ withdrawn: NOTICE_ID, holderName: "x" })).toBe(false);
    expect(isTombstone({ withdrawn: "yes" })).toBe(false);
    expect(isTombstone(licencePayload())).toBe(false);
  });
});

describe("a genuine notice", () => {
  it("makes the licence withdrawn, shows nothing of it, and does not even read it", async () => {
    const w = makeWorld();
    withNotice(w, NOTICE_ID, [notice()]);
    const r = await verifyLicence(LICENCE_ID, w.deps());
    expect(r.verdict).toBe("withdrawn");
    expect(r.reason).toBe("withdrawn");
    notShown(r);
    expect(r.trust.issuer).toBe("oik");
    expect(r.withdrawal).toMatchObject({ noticeId: NOTICE_ID, date: "2026-11-20T10:00:00Z", category: "court_order", deployedAtNonce: 10 });
    expect(r.withdrawal?.proof.match).toBe(true);
    expect(w.fetchLatestCalls).not.toContain(LICENCE_ID);
    expect(AUTHENTIC_VERDICTS as readonly string[]).not.toContain(r.verdict);
  });

  it("names the licence in another spelling (with 0x): still this licence", async () => {
    const w = makeWorld();
    const hex = LICENCE_ID.split(":").pop() as string;
    withNotice(w, NOTICE_ID, [notice({ licence: `urn:tar:eip155.${CHAIN_ID}:0x${hex}` })]);
    expect((await verifyLicence(LICENCE_ID, w.deps())).verdict).toBe("withdrawn");
  });

  it("a presented licence file of a withdrawn record is withdrawn, and its contents are not echoed back", async () => {
    const w = makeWorld();
    withNotice(w, NOTICE_ID, [notice()]);
    const r = await verifyLicence(LICENCE_ID, w.deps(), { version: 1, data: licencePayload() });
    expect(r.verdict).toBe("withdrawn");
    notShown(r);
  });

  it("a revoked licence can be withdrawn too", async () => {
    const v1 = licencePayload();
    const w = makeWorld([v1, applyEvent(v1, { type: "revoked", reason: "issued_in_error" }, AT)]);
    withNotice(w, NOTICE_ID, [notice()]);
    expect((await verifyLicence(LICENCE_ID, w.deps())).verdict).toBe("withdrawn");
  });

  it("the doctors' chamber withdraws its own licence with its own notice", async () => {
    const w = makeWorld([], [medicalPayload()]);
    withNotice(w, DOCTORS_NOTICE_ID, [notice({}, MEDICAL_LICENCE_ID, DOCTORS_ROOT_ID)], DOCTORS_WALLET, MEDICAL_LICENCE_ID);
    const r = await verifyLicence(MEDICAL_LICENCE_ID, w.deps());
    expect(r.verdict).toBe("withdrawn");
    expect(r.trust.issuer).toBe("omk");
  });

  it("with the root schema ids published, the notice must name its own chamber's root", async () => {
    const trust = TRUST.map((t) => ({ ...t, rootId: t.id === "oik" ? ROOT_ID : DOCTORS_ROOT_ID }));
    const w = makeWorld();
    withNotice(w, NOTICE_ID, [notice()]);
    expect((await verifyLicence(LICENCE_ID, w.deps({ trust }))).verdict).toBe("withdrawn");
    // Under the profile id (deployed by the same wallet, but not the root): not this chamber's notice.
    const w2 = makeWorld();
    withNotice(w2, NOTICE_ID, [notice({ "@context": PROFILE_ID })]);
    ignoredNoticeAndValid(await verifyLicence(LICENCE_ID, w2.deps({ trust })));
  });
});

describe("notices that must be ignored (the licence stays as it is)", () => {
  it("anchored by the OTHER chamber's wallet: the doctors cannot withdraw a nurse's licence", async () => {
    const w = makeWorld();
    withNotice(w, DOCTORS_NOTICE_ID, [notice({}, LICENCE_ID, DOCTORS_ROOT_ID)], DOCTORS_WALLET);
    ignoredNoticeAndValid(await verifyLicence(LICENCE_ID, w.deps()));
  });

  it("and the nurses cannot withdraw a doctor's licence", async () => {
    const w = makeWorld([], [medicalPayload()]);
    withNotice(w, NOTICE_ID, [notice({}, MEDICAL_LICENCE_ID)], ISSUER_WALLET, MEDICAL_LICENCE_ID);
    ignoredNoticeAndValid(await verifyLicence(MEDICAL_LICENCE_ID, w.deps()));
  });

  it("anchored by a wallet that is no chamber's", async () => {
    const w = makeWorld();
    withNotice(w, FOREIGN_ID, [notice()], OTHER_WALLET);
    ignoredNoticeAndValid(await verifyLicence(LICENCE_ID, w.deps()));
  });

  it("a look-alike contract that claims the chamber as owner() but was not deployed by its wallet", async () => {
    const w = makeWorld();
    withNotice(w, LOOKALIKE_ID, [notice()], ISSUER_WALLET);
    ignoredNoticeAndValid(await verifyLicence(LICENCE_ID, w.deps()));
  });

  it("deployed by the chamber's wallet, but owner() names someone else", async () => {
    const w = makeWorld();
    withNotice(w, NOTICE_ID, [notice()], OTHER_WALLET);
    ignoredNoticeAndValid(await verifyLicence(LICENCE_ID, w.deps()));
  });

  it("an altered notice: the Registry's copy differs from what was anchored", async () => {
    const w = makeWorld();
    withNotice(w, NOTICE_ID, [notice({ licence: MEDICAL_LICENCE_ID })]);
    // The stored copy is rewritten to name our licence; the contract still holds the original.
    w.store.set(NOTICE_ID, [notice()]);
    ignoredNoticeAndValid(await verifyLicence(LICENCE_ID, w.deps()));
  });

  it("a genuine notice for a DIFFERENT licence, handed out for this one", async () => {
    const w = makeWorld();
    withNotice(w, NOTICE_ID, [notice({ licence: `urn:tar:eip155.${CHAIN_ID}:${deployedByIssuer(7)}` })]);
    ignoredNoticeAndValid(await verifyLicence(LICENCE_ID, w.deps()));
  });

  it("anchored by the chamber but not shaped as a notice (it carries the holder's name)", async () => {
    const w = makeWorld();
    withNotice(w, NOTICE_ID, [{ ...notice(), holderName: "Arbër Hoxha" }]);
    ignoredNoticeAndValid(await verifyLicence(LICENCE_ID, w.deps()));
  });

  it("an old version of a notice contract that now holds something else", async () => {
    const w = makeWorld();
    withNotice(w, NOTICE_ID, [notice(), notice({ licence: MEDICAL_LICENCE_ID })]);
    w.notices.set(LICENCE_ID, NOTICE_ID);
    const deps = w.deps({ fetchWithdrawal: async () => ({ id: NOTICE_ID, ...(await w.honestVersion(NOTICE_ID, 1))! }) });
    ignoredNoticeAndValid(await verifyLicence(LICENCE_ID, deps));
  });

  it("a @context that no chamber wallet deployed", async () => {
    const w = makeWorld();
    withNotice(w, NOTICE_ID, [notice({ "@context": LOOKALIKE_ID })]);
    ignoredNoticeAndValid(await verifyLicence(LICENCE_ID, w.deps()));
  });

  it("a notice with no contract behind it (invented by the server)", async () => {
    const w = makeWorld();
    const invented: FetchedNotice = { id: NOTICE_ID, version: 1, data: notice(), checksum: null };
    ignoredNoticeAndValid(await verifyLicence(LICENCE_ID, w.deps({ fetchWithdrawal: async () => invented })));
  });

  it("the licence's own record presented as its notice", async () => {
    const w = makeWorld();
    const self: FetchedNotice = { id: LICENCE_ID, ...(await w.honestLatest(LICENCE_ID))! };
    ignoredNoticeAndValid(await verifyLicence(LICENCE_ID, w.deps({ fetchWithdrawal: async () => self })));
  });

  it("no notice ever turns a record that is not a chamber's into anything but untrusted", async () => {
    const w = makeWorld([]);
    w.anchor(FOREIGN_ID, [licencePayload()], OTHER_WALLET);
    withNotice(w, NOTICE_ID, [notice({ licence: FOREIGN_ID })], ISSUER_WALLET, FOREIGN_ID);
    const r = await verifyLicence(FOREIGN_ID, w.deps());
    expect(r.verdict).toBe("untrusted");
    expect(r.withdrawal).toBeNull();
  });

  it("an ignored notice never makes an altered licence valid", async () => {
    const w = makeWorld();
    withNotice(w, FOREIGN_ID, [notice()], OTHER_WALLET);
    w.store.set(LICENCE_ID, [altered(licencePayload(), (p) => { p.validUntil = "2040-12-31"; })]);
    const r = await verifyLicence(LICENCE_ID, w.deps());
    expect(r.verdict).toBe("tampered");
    expect(r.reason).toBe("registry_mismatch");
  });
});

describe("erased stored copies (tombstones)", () => {
  it("a tombstone WITH a verified notice is withdrawn, not tampered: the notice is checked first", async () => {
    const v1 = licencePayload();
    const w = makeWorld([v1, applyEvent(v1, { type: "suspended", reason: "administrative" }, AT)]);
    withNotice(w, NOTICE_ID, [notice()]);
    erase(w, LICENCE_ID, NOTICE_ID);
    const r = await verifyLicence(LICENCE_ID, w.deps());
    expect(r.verdict).toBe("withdrawn");
    notShown(r);
  });

  it("a tombstone WITHOUT a notice is a Registry that lies: tampered, as before", async () => {
    const w = makeWorld();
    erase(w, LICENCE_ID, NOTICE_ID);
    const r = await verifyLicence(LICENCE_ID, w.deps());
    expect(r.verdict).toBe("tampered");
    expect(r.reason).toBe("registry_mismatch");
    expect(r.licence).toBeNull();
  });

  it("a tombstone with a notice that fails its check is tampered too", async () => {
    const w = makeWorld();
    withNotice(w, LOOKALIKE_ID, [notice()], ISSUER_WALLET);
    erase(w, LICENCE_ID, LOOKALIKE_ID);
    expect((await verifyLicence(LICENCE_ID, w.deps())).verdict).toBe("tampered");
  });
});

describe("a Registry or server that lies about notices", () => {
  it("HIDING a notice of an erased licence cannot bring the licence back: tampered", async () => {
    const w = makeWorld();
    withNotice(w, NOTICE_ID, [notice()]);
    erase(w, LICENCE_ID, NOTICE_ID);
    const r = await verifyLicence(LICENCE_ID, w.deps({ fetchWithdrawal: async () => null }));
    expect(r.verdict).toBe("tampered");
  });

  it("hiding a notice BEFORE erasure shows the licence as recorded (the one thing a hiding server can do)", async () => {
    const w = makeWorld();
    withNotice(w, NOTICE_ID, [notice()]);
    expect((await verifyLicence(LICENCE_ID, w.deps({ fetchWithdrawal: async () => null }))).verdict).toBe("valid");
  });

  it("ADDING an unanchored notice hides nothing", async () => {
    const w = makeWorld();
    w.store.set(NOTICE_ID, [notice()]);
    const added = async (): Promise<FetchedNotice> => ({ id: NOTICE_ID, version: 1, data: notice(), checksum: null });
    ignoredNoticeAndValid(await verifyLicence(LICENCE_ID, w.deps({ fetchWithdrawal: added })));
  });

  it("refusing the record as 'withdrawn' without a verifiable notice: unverifiable, never the content", async () => {
    const w = makeWorld();
    const r = await verifyLicence(LICENCE_ID, w.deps({ fetchLatest: async () => { throw new WithdrawnRecordError(); } }));
    expect(r.verdict).toBe("unverifiable");
    expect(r.reason).toBe("withdrawal_unverified");
    expect(r.licence).toBeNull();
  });

  it("a notice source that is down: unverifiable, never valid", async () => {
    const w = makeWorld();
    const r = await verifyLicence(LICENCE_ID, w.deps({ fetchWithdrawal: async () => { throw new PayloadSourceError(); } }));
    expect(r.verdict).toBe("unverifiable");
    expect(r.reason).toBe("registry_unreachable");
  });

  it("the chain failing while the notice is checked: unverifiable", async () => {
    const w = makeWorld();
    withNotice(w, NOTICE_ID, [notice()]);
    const deps = w.deps();
    const realState = w.chain.state.bind(w.chain);
    w.chain.state = async (c) => {
      if (c === parseTarId(NOTICE_ID).contract) throw new ChainError("rpc_unreachable", "down");
      return realState(c);
    };
    const r = await verifyLicence(LICENCE_ID, deps);
    expect(r.verdict).toBe("unverifiable");
    expect(r.reason).toBe("rpc_unreachable");
  });
});

describe("verifyWithdrawalNotice on its own (as the server and the erase script use it)", () => {
  it("accepts the genuine notice for its chamber only", async () => {
    const w = makeWorld();
    withNotice(w, NOTICE_ID, [notice()]);
    const fetched = (await w.honestWithdrawal(LICENCE_ID))!;
    const deps = { chain: w.chain, chainId: CHAIN_ID };
    expect(await verifyWithdrawalNotice(fetched, LICENCE_ID, TRUST[0], deps)).not.toBeNull();
    expect(await verifyWithdrawalNotice(fetched, LICENCE_ID, TRUST[1], deps)).toBeNull();
    expect(await verifyWithdrawalNotice(fetched, MEDICAL_LICENCE_ID, TRUST[0], deps)).toBeNull();
    expect(await verifyWithdrawalNotice(fetched, LICENCE_ID, TRUST[0], { ...deps, chainId: 1 })).toBeNull();
  });
});

describe("the history of a withdrawn record", () => {
  it("is not served: the fetcher's refusal reaches the caller", async () => {
    const w = makeWorld();
    await expect(verifyHistory(LICENCE_ID, w.chain, async () => { throw new WithdrawnRecordError(); })).rejects.toBeInstanceOf(WithdrawnRecordError);
  });
});
