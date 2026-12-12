/** The licence's own rules: schemas, transitions, expiry, the credential file, the diff. */
import { describe, expect, it } from "vitest";
import { parseCredentialFile } from "@/lib/client/api";
import { diffPayloads } from "@/lib/licence/diff";
import { walletDid, walletFromDid } from "@/lib/licence/profile";
import {
  EVENT_TYPES, TransitionError, allowedEvents, applyEvent, buildIssuedPayload, credentialFileSchema,
  eventInputSchema, isExpired, issueInputSchema, licencePayloadSchema, toCredentialFile,
  type EventInput, type LicencePayload,
} from "@/lib/licence/types";
import { ISSUER_WALLET, LICENCE_ID, NOW, PROFILE_ID, licencePayload } from "../helpers/fakes";

const input = { issuer: "oik", licenceNumber: "OIK-700001", holderName: "Arbër Hoxha", profession: "nurse", validFrom: "2026-01-01", validUntil: "2030-12-31" };
const ok = (schema: { safeParse(v: unknown): { success: boolean } }, v: unknown) => schema.safeParse(v).success;

const EVENTS: EventInput[] = [
  { type: "renewed", validUntil: "2040-01-01" },
  { type: "amended", holderName: "Arbër Hoxha-Krasniqi" },
  { type: "suspended", reason: "administrative" },
  { type: "reinstated" },
  { type: "revoked", reason: "holder_request" },
];

function codeOf(fn: () => unknown): string {
  try {
    fn();
  } catch (err) {
    if (err instanceof TransitionError) return err.code;
    throw err;
  }
  return "allowed";
}

describe("issue input", () => {
  it("accepts a normal licence and names with Albanian letters, hyphens and apostrophes", () => {
    expect(ok(issueInputSchema, input)).toBe(true);
    for (const holderName of ["Fatmir Çitaku", "Teuta Shala-Berisha", "Xhevdet O'Neill", "Arbër Hoxha", "Dr. Ana Krasniqi"])
      expect(ok(issueInputSchema, { ...input, holderName }), holderName).toBe(true);
  });

  const hostileNames: [string, string][] = [
    ["HTML", "<script>alert(1)</script>"],
    ["an HTML attribute break", 'Ana" onmouseover="x'],
    ["an image tag", "Ana <img src=x onerror=alert(1)>"],
    ["an entity", "Ana &lt;b&gt;"],
    ["a template expression", "{{constructor.constructor('x')()}}"],
    ["a JSON break", 'Ana","status":"revoked'],
    ["81 characters", "A".repeat(81)],
    ["10 000 characters", "A".repeat(10_000)],
    ["2 characters", "Al"],
    ["empty", ""],
    ["only spaces", "      "],
    ["digits", "Ana 123"],
    ["a newline", "Ana\nKrasniqi"],
    ["a tab", "Ana\tKrasniqi"],
    ["a NUL", "Ana\u0000Krasniqi"],
    ["a right-to-left override", "Ana ‮iqinsarK"],
    ["a zero-width joiner", "Ana‍Krasniqi"],
    ["a zero-width space", "Ana​Krasniqi"],
    ["an emoji", "Ana 😀"],
    ["starting with a combining mark", "̈Ana"],
    ["starting with a hyphen", "-Ana Krasniqi"],
    ["a slash", "Ana/Krasniqi"],
    ["a backslash", "Ana\\Krasniqi"],
    ["a semicolon", "Ana; DROP TABLE"],
  ];
  it.each(hostileNames)("refuses a name with %s", (_n, holderName) => {
    expect(ok(issueInputSchema, { ...input, holderName })).toBe(false);
  });

  it("refuses non-string names", () => {
    for (const holderName of [null, 1, ["Ana Krasniqi"], { toString: () => "Ana Krasniqi" }, true, undefined])
      expect(ok(issueInputSchema, { ...input, holderName })).toBe(false);
  });

  it("refuses malformed licence numbers", () => {
    for (const licenceNumber of ["OIK-70000", "OIK-7000001", "oik-700001", "OIK 700001", "OIK-70000a", " OIK-700001", "OIK-700001 ", "OIK-700001\n", "OIK-７００００１", "OIK-٧٠٠٠٠١", "XOIK-700001", 700001, null, ""])
      expect(ok(issueInputSchema, { ...input, licenceNumber }), String(licenceNumber)).toBe(false);
  });

  it("refuses extra fields: nobody can inject status, event, @context or __proto__", () => {
    expect(ok(issueInputSchema, { ...input, status: "active" })).toBe(false);
    expect(ok(issueInputSchema, { ...input, event: { type: "issued", date: "2020-01-01T00:00:00Z" } })).toBe(false);
    expect(ok(issueInputSchema, { ...input, "@context": "urn:tar:eip155.1:" + "0".repeat(40) })).toBe(false);
    expect(ok(issueInputSchema, JSON.parse(JSON.stringify(input).replace(/^\{/, '{"__proto__":{"status":"revoked"},')))).toBe(false);
    expect(ok(issueInputSchema, JSON.parse(JSON.stringify(input).replace(/^\{/, '{"constructor":{},')))).toBe(false);
  });

  it("refuses missing fields, wrong types, unknown professions, null, arrays", () => {
    for (const key of Object.keys(input)) {
      const copy: Record<string, unknown> = { ...input };
      delete copy[key];
      expect(ok(issueInputSchema, copy), `without ${key}`).toBe(false);
    }
    for (const v of [null, undefined, [], [input], "x", 1, { ...input, profession: "doctor" }, { ...input, profession: "Nurse" }, { ...input, validFrom: 20260101 }])
      expect(ok(issueInputSchema, v)).toBe(false);
  });

  it("refuses validity that ends on or before it starts", () => {
    expect(ok(issueInputSchema, { ...input, validFrom: "2026-01-01", validUntil: "2026-01-01" })).toBe(false);
    expect(ok(issueInputSchema, { ...input, validFrom: "2026-01-02", validUntil: "2026-01-01" })).toBe(false);
    expect(ok(issueInputSchema, { ...input, validFrom: "2026-01-01", validUntil: "2026-01-02" })).toBe(true);
  });

  it("refuses malformed dates", () => {
    for (const d of ["2026-13-01", "2026-00-10", "2026-01-00", "2026-01-32", "2026-1-1", "01-01-2026", "2026/01/01", "2026-01-01T00:00:00Z", "20260101", " 2026-01-01", "2026-01-01 ", "+002026-01-01", "", "tomorrow", "２０２６-01-01"])
      expect(ok(issueInputSchema, { ...input, validFrom: "2020-01-01", validUntil: d }), d).toBe(false);
  });

  it("BUG: refuses dates that do not exist in the calendar (30 and 31 February, 31 April, 29 February of a common year)", () => {
    // isoDate checks the shape and then Date.parse, and V8's Date.parse rolls 2027-02-30 over to
    // 2 March instead of rejecting it. A licence "valid until 2027-02-30" can be issued and anchored.
    for (const d of ["2027-02-30", "2027-02-31", "2027-04-31", "2027-02-29", "2027-06-31"])
      expect(ok(issueInputSchema, { ...input, validFrom: "2026-01-01", validUntil: d }), d).toBe(false);
    expect(ok(issueInputSchema, { ...input, validFrom: "2026-01-01", validUntil: "2028-02-29" })).toBe(true); // a real leap day
  });

  it("buildIssuedPayload: always active, type and profile fixed, name spacing normalised, nothing else carried over", () => {
    const hostile = { ...input, holderName: "  Arbër    Hoxha ", status: "revoked", extra: 1 } as unknown as Parameters<typeof buildIssuedPayload>[1];
    const p = buildIssuedPayload(PROFILE_ID, hostile, NOW);
    expect(p).toEqual({
      "@context": PROFILE_ID, "@type": "NursingLicence", licenceNumber: "OIK-700001", holderName: "Arbër Hoxha",
      profession: "nurse", status: "active", validFrom: "2026-01-01", validUntil: "2030-12-31",
      event: { type: "issued", date: "2026-11-24T12:00:00Z" },
    });
    expect(ok(licencePayloadSchema, p)).toBe(true);
  });
});

describe("licence payload schema", () => {
  it("accepts what the application builds, at every stage of a lifecycle", () => {
    let p = licencePayload();
    expect(ok(licencePayloadSchema, p)).toBe(true);
    for (const e of [EVENTS[1], EVENTS[2], EVENTS[3], EVENTS[0], EVENTS[4]]) {
      p = applyEvent(p, e, NOW);
      expect(ok(licencePayloadSchema, p), e.type).toBe(true);
    }
  });

  it("refuses unknown fields at both levels, unknown values, and wrong types", () => {
    const p = licencePayload();
    const bad: unknown[] = [
      { ...p, note: "x" }, { ...p, event: { ...p.event, by: "x" } }, { ...p, status: "expired" }, { ...p, status: "ACTIVE" },
      { ...p, "@type": "Diploma" }, { ...p, "@context": null }, { ...p, "@context": [PROFILE_ID] }, { ...p, validUntil: 20301231 },
      { ...p, event: { type: "deleted", date: p.event.date } }, { ...p, event: { type: "issued", date: "2026-01-01T09:00:00+01:00" } },
      { ...p, event: { type: "issued", date: "2026-01-01T09:00:00.000Z" } }, { ...p, event: null }, { ...p, event: [] },
      { ...p, event: { type: "revoked", date: p.event.date, reason: "because" } }, { ...p, licenceNumber: 700001 },
      null, [], "licence", 1,
    ];
    for (const v of bad) expect(ok(licencePayloadSchema, v), JSON.stringify(v)).toBe(false);
  });
});

describe("event input", () => {
  it("accepts each event in its minimal form", () => {
    for (const e of EVENTS) expect(ok(eventInputSchema, e), e.type).toBe(true);
    expect(ok(eventInputSchema, { type: "amended", profession: "midwife" })).toBe(true);
  });

  it("refuses 'issued', unknown types, missing type, and extra fields that would smuggle a change in", () => {
    const bad: unknown[] = [
      { type: "issued" }, { type: "deleted" }, {}, null, [], "revoked", { type: "REVOKED", reason: "administrative" },
      { type: "reinstated", status: "active", validUntil: "2099-01-01" },
      { type: "reinstated", holderName: "Someone Else" },
      { type: "renewed", validUntil: "2040-01-01", status: "active" },
      { type: "renewed", validUntil: "2040-01-01", holderName: "Someone Else" },
      { type: "amended", holderName: "Arbër Hoxha", licenceNumber: "OIK-700002" },
      { type: "amended", holderName: "Arbër Hoxha", validUntil: "2099-01-01" },
      { type: "amended", holderName: "Arbër Hoxha", status: "active" },
      { type: "suspended", reason: "administrative", validUntil: "2099-01-01" },
      { type: "revoked", reason: "administrative", date: "2020-01-01T00:00:00Z" },
    ];
    for (const v of bad) expect(ok(eventInputSchema, v), JSON.stringify(v)).toBe(false);
  });

  it("refuses an amendment that names nothing, a renewal without a date, a status change without a reason", () => {
    expect(ok(eventInputSchema, { type: "amended" })).toBe(false);
    expect(ok(eventInputSchema, { type: "renewed" })).toBe(false);
    expect(ok(eventInputSchema, { type: "renewed", validUntil: "soon" })).toBe(false);
    expect(ok(eventInputSchema, { type: "suspended" })).toBe(false);
    expect(ok(eventInputSchema, { type: "revoked" })).toBe(false);
    expect(ok(eventInputSchema, { type: "suspended", reason: "correction" })).toBe(false);
    expect(ok(eventInputSchema, { type: "suspended", reason: "issued_in_error" })).toBe(false);
    expect(ok(eventInputSchema, { type: "revoked", reason: "correction" })).toBe(false);
    expect(ok(eventInputSchema, { type: "amended", holderName: "<b>Ana</b>" })).toBe(false);
    expect(ok(eventInputSchema, { type: "amended", profession: "surgeon" })).toBe(false);
  });
});

describe("transitions", () => {
  const active = licencePayload();
  const suspended = applyEvent(active, { type: "suspended", reason: "administrative" }, NOW);
  const revoked = applyEvent(active, { type: "revoked", reason: "disciplinary_decision" }, NOW);

  it("the full table of what is allowed from each status", () => {
    const table = (from: LicencePayload) => Object.fromEntries(EVENTS.map((e) => [e.type, codeOf(() => applyEvent(from, e, NOW))]));
    expect(table(active)).toEqual({ renewed: "allowed", amended: "allowed", suspended: "allowed", reinstated: "not_allowed", revoked: "allowed" });
    expect(table(suspended)).toEqual({ renewed: "not_allowed", amended: "allowed", suspended: "not_allowed", reinstated: "allowed", revoked: "allowed" });
    expect(table(revoked)).toEqual({ renewed: "not_allowed", amended: "not_allowed", suspended: "not_allowed", reinstated: "not_allowed", revoked: "not_allowed" });
  });

  it("revoked is final: no event of any kind, also after suspension first, also with odd inputs", () => {
    expect(allowedEvents("revoked")).toEqual([]);
    const viaSuspension = applyEvent(suspended, { type: "revoked", reason: "administrative" }, NOW);
    for (const from of [revoked, viaSuspension]) {
      for (const e of EVENTS) expect(() => applyEvent(from, e, NOW)).toThrow(TransitionError);
      for (const type of EVENT_TYPES) expect(() => applyEvent(from, { type } as unknown as EventInput, NOW)).toThrow(TransitionError);
    }
  });

  it("'issued' can never be applied as an event, from any status", () => {
    for (const from of [active, suspended, revoked]) expect(() => applyEvent(from, { type: "issued" } as unknown as EventInput, NOW)).toThrow(TransitionError);
    expect(() => applyEvent(active, { type: "nonsense" } as unknown as EventInput, NOW)).toThrow();
  });

  it("each event changes only what it should", () => {
    const renewed = applyEvent(active, { type: "renewed", validUntil: "2035-01-01" }, NOW);
    expect(renewed).toEqual({ ...active, validUntil: "2035-01-01", event: { type: "renewed", date: "2026-11-24T12:00:00Z" } });
    expect(suspended).toEqual({ ...active, status: "suspended", event: { type: "suspended", date: "2026-11-24T12:00:00Z", reason: "administrative" } });
    expect(applyEvent(suspended, { type: "reinstated" }, NOW)).toEqual({ ...active, event: { type: "reinstated", date: "2026-11-24T12:00:00Z" } });
    expect(revoked).toEqual({ ...active, status: "revoked", event: { type: "revoked", date: "2026-11-24T12:00:00Z", reason: "disciplinary_decision" } });
    const amended = applyEvent(suspended, { type: "amended", profession: "midwife" }, NOW);
    expect(amended).toEqual({ ...suspended, profession: "midwife", event: { type: "amended", date: "2026-11-24T12:00:00Z", reason: "correction" } });
    expect(amended.status).toBe("suspended"); // a correction does not lift a suspension
  });

  it("does not mutate the current payload", () => {
    const before = structuredClone(active);
    for (const e of EVENTS) codeOf(() => applyEvent(active, e, NOW));
    expect(active).toEqual(before);
  });

  it("extra properties on the event input do not reach the payload", () => {
    const sneaky = { type: "reinstated", status: "active", validUntil: "2099-01-01", licenceNumber: "OIK-000000" } as unknown as EventInput;
    expect(applyEvent(suspended, sneaky, NOW)).toEqual({ ...active, event: { type: "reinstated", date: "2026-11-24T12:00:00Z" } });
    const sneakyRenewal = { type: "renewed", validUntil: "2035-01-01", status: "revoked", holderName: "X Y Z" } as unknown as EventInput;
    expect(applyEvent(active, sneakyRenewal, NOW).holderName).toBe(active.holderName);
    expect(applyEvent(active, sneakyRenewal, NOW).status).toBe("active");
  });

  it("renewal to an earlier date, the same date, or a date not after today is refused", () => {
    expect(codeOf(() => applyEvent(active, { type: "renewed", validUntil: "2030-12-30" }, NOW))).toBe("validity");
    expect(codeOf(() => applyEvent(active, { type: "renewed", validUntil: "2030-12-31" }, NOW))).toBe("validity");
    expect(codeOf(() => applyEvent(active, { type: "renewed", validUntil: "2020-01-01" }, NOW))).toBe("validity");
    expect(codeOf(() => applyEvent(active, { type: "renewed", validUntil: "2031-01-01" }, NOW))).toBe("allowed");
    const lapsed = licencePayload({ validFrom: "2019-01-01", validUntil: "2020-01-01" });
    expect(codeOf(() => applyEvent(lapsed, { type: "renewed", validUntil: "2021-01-01" }, NOW))).toBe("validity"); // later, but still in the past
    expect(codeOf(() => applyEvent(lapsed, { type: "renewed", validUntil: "2026-11-24" }, NOW))).toBe("validity"); // today
    expect(codeOf(() => applyEvent(lapsed, { type: "renewed", validUntil: "2026-11-25" }, NOW))).toBe("allowed");
  });

  it("an amendment that changes nothing is refused, also when it differs only in spacing", () => {
    expect(codeOf(() => applyEvent(active, { type: "amended", holderName: active.holderName }, NOW))).toBe("no_change");
    expect(codeOf(() => applyEvent(active, { type: "amended", profession: active.profession }, NOW))).toBe("no_change");
    expect(codeOf(() => applyEvent(active, { type: "amended", holderName: active.holderName, profession: active.profession }, NOW))).toBe("no_change");
    expect(codeOf(() => applyEvent(active, { type: "amended", holderName: "  Arbër   Hoxha " }, NOW))).toBe("no_change");
    expect(codeOf(() => applyEvent(active, { type: "amended" } as EventInput, NOW))).toBe("no_change");
  });
});

describe("expiry", () => {
  it("a licence is in force up to and including validUntil (Kosovo's date: UTC+1 in winter, UTC+2 in summer)", () => {
    const l = { validUntil: "2026-11-24" };
    expect(isExpired(l, new Date("2026-11-23T12:00:00Z"))).toBe(false);
    expect(isExpired(l, new Date("2026-11-24T00:00:00Z"))).toBe(false);
    expect(isExpired(l, new Date("2026-11-24T22:59:59.999Z"))).toBe(false);
    expect(isExpired(l, new Date("2026-11-24T23:00:00Z"))).toBe(true);
    expect(isExpired({ validUntil: "2026-07-10" }, new Date("2026-07-10T21:59:59Z"))).toBe(false);
    expect(isExpired({ validUntil: "2026-07-10" }, new Date("2026-07-10T22:00:00Z"))).toBe(true);
    expect(isExpired({ validUntil: "2026-12-31" }, new Date("2027-01-01T00:00:00Z"))).toBe(true);
    expect(isExpired({ validUntil: "2028-02-29" }, new Date("2028-02-29T10:00:00Z"))).toBe(false);
    expect(isExpired({ validUntil: "2028-02-29" }, new Date("2028-03-01T00:00:00Z"))).toBe(true);
  });

  it("'today' is Kosovo's date: a licence expires at local midnight, not at UTC midnight", () => {
    // 00:30 on 25 November in Prishtina is 23:30 UTC on the 24th.
    expect(isExpired({ validUntil: "2026-11-24" }, new Date("2026-11-24T23:30:00Z"))).toBe(true);
  });
});

describe("credential file", () => {
  const file = toCredentialFile(LICENCE_ID, 1, licencePayload());
  const parse = (v: unknown) => parseCredentialFile(typeof v === "string" ? v : JSON.stringify(v));

  it("round-trips, pretty-printed or not, and keeps the payload untouched", () => {
    expect(parse(file)).toEqual(file);
    expect(parseCredentialFile(JSON.stringify(file, null, 2))).toEqual(file);
  });

  it("refuses version zero, negative, fractional, a string, missing, null, huge exponent", () => {
    for (const version of [0, -1, 1.5, "1", null, undefined, [1], true]) expect(parse({ ...file, version }), String(version)).toBeNull();
    expect(parseCredentialFile(JSON.stringify(file).replace('"version":1', '"version":1e400'))).toBeNull();
    expect(parseCredentialFile(JSON.stringify(file).replace('"version":1', '"version":-0'))).toBeNull();
    expect(credentialFileSchema.safeParse({ ...file, version: 1.0 }).success).toBe(true);
  });

  it("refuses a wrong format marker, a bad id, and things that are not credential files", () => {
    expect(parse({ ...file, format: "licenca.credential/v2" })).toBeNull();
    expect(parse({ ...file, format: undefined })).toBeNull();
    for (const id of ["", "x", `${LICENCE_ID}:1`, `${LICENCE_ID}\n`, `${LICENCE_ID}/../x`, null, 1, [LICENCE_ID]]) expect(parse({ ...file, id })).toBeNull();
    for (const text of ["", "not json", "null", "[]", "1", '"x"', "{", JSON.stringify(licencePayload()), "﻿" + JSON.stringify(file)]) expect(parseCredentialFile(text)).toBeNull();
  });
});

describe("wallet DIDs", () => {
  it("round-trips and lower-cases", () => {
    expect(walletFromDid(walletDid(31337, ISSUER_WALLET))).toBe(ISSUER_WALLET);
    expect(walletFromDid("did:pkh:eip155:31337:0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266")).toBe(ISSUER_WALLET);
  });

  it("refuses anything else", () => {
    for (const did of [null, undefined, 1, "", ISSUER_WALLET, `did:pkh:eip155:31337:${ISSUER_WALLET.slice(2)}`, `did:pkh:eip155:31337:${ISSUER_WALLET}0`, `did:pkh:eip155:31337:${ISSUER_WALLET}\n`, `x did:pkh:eip155:31337:${ISSUER_WALLET}`, `did:key:${ISSUER_WALLET}`, [`did:pkh:eip155:31337:${ISSUER_WALLET}`]])
      expect(walletFromDid(did)).toBeNull();
  });
});

describe("diffPayloads (timeline display)", () => {
  it("lists changed, added and removed fields by dotted path", () => {
    const a = licencePayload();
    const b = applyEvent(a, { type: "suspended", reason: "administrative" }, NOW);
    expect(diffPayloads(a, b).map((c) => c.path)).toEqual(["event.date", "event.reason", "event.type", "status"]);
    expect(diffPayloads(a, a)).toEqual([]);
    expect(diffPayloads({ a: 1 }, { a: "1" })).toEqual([{ path: "a", before: 1, after: "1" }]);
    expect(diffPayloads({ a: [1, 2] }, { a: [2, 1] })).toHaveLength(1);
  });

  it("BUG (low): two payloads that hash differently must never show an empty diff", () => {
    // A key containing a dot collides with a nested path, and an empty object flattens to nothing,
    // so different payloads can be shown as "no change". Licence payloads cannot hit this (the
    // schema is strict); a non-licence record in a timeline could.
    expect(diffPayloads({ "a.b": 1 }, { a: { b: 1 } })).not.toEqual([]);
    expect(diffPayloads({ a: {} }, {})).not.toEqual([]);
    expect(diffPayloads({ a: {} }, { a: [] }).length + diffPayloads({ a: {} }, { b: {} }).length).toBeGreaterThanOrEqual(2);
  });
});
