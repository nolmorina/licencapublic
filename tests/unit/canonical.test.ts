/**
 * Canonicalisation and hashing. JCS (RFC 8785) must make the hash independent of how a file is
 * written (key order, whitespace, number spelling, escapes) and dependent on everything else.
 */
import { describe, expect, it } from "vitest";
import { recheck } from "@/lib/licence/verify";
import { canonicalize, digestPayload, sameChecksum, sha256Hex } from "@/lib/registry/canonical";
import { licencePayload } from "../helpers/fakes";

const digestOfText = (json: string) => digestPayload(JSON.parse(json)).checksum;

describe("JCS: RFC 8785 conformance", () => {
  it("matches the RFC's own example (section 3.2.2 / 3.2.3)", () => {
    const input = String.raw`{
      "numbers": [333333333.33333329, 1E30, 4.50, 2e-3, 0.000000000000000000000000001],
      "string": "\u20ac$\u000F\u000aA'\u0042\u0022\u005c\\\"\/",
      "literals": [null, true, false]
    }`;
    const expected = String.raw`{"literals":[null,true,false],"numbers":[333333333.3333333,1e+30,4.5,0.002,1e-27],"string":"€$\u000f\nA'B\"\\\\\"/"}`;
    expect(canonicalize(JSON.parse(input))).toBe(expected);
  });

  it("sorts keys by UTF-16 code unit (RFC 8785 section 3.2.3 example)", () => {
    const input = String.raw`{"\u20ac":"Euro Sign","\r":"Carriage Return","\ufb33":"Hebrew Letter Dalet With Dagesh","1":"One","\ud83d\ude00":"Emoji: Grinning Face","\u0080":"Control","\u00f6":"Latin Small Letter O With Diaeresis"}`;
    const order = [...canonicalize(JSON.parse(input)).matchAll(/:"([^"]+)"/g)].map((m) => m[1]);
    expect(order).toEqual([
      "Carriage Return", "One", "Control", "Latin Small Letter O With Diaeresis", "Euro Sign",
      "Emoji: Grinning Face", "Hebrew Letter Dalet With Dagesh",
    ]);
  });

  it("gives the known SHA-256 values", () => {
    expect(sha256Hex("")).toBe("0xe3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
    expect(sha256Hex("abc")).toBe("0xba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    // The skill's observed value: the Registry anchored CDAB067E… for {"a":"x","b":1}.
    expect(digestPayload({ b: 1, a: "x" }).canonical).toBe('{"a":"x","b":1}');
    expect(digestPayload({ b: 1, a: "x" }).checksum.startsWith("0xcdab067e")).toBe(true);
  });

  it("hashes UTF-8 bytes, not UTF-16 units", () => {
    const d = digestPayload({ n: "Arbër Çollaku €" });
    expect(d.bytes).toBe(new TextEncoder().encode(d.canonical).length);
    expect(d.bytes).toBeGreaterThan(d.canonical.length);
  });
});

describe("a presented file written differently must hash the same", () => {
  const payload = licencePayload();
  const base = digestPayload(payload).checksum;

  it("key order", () => {
    const reversed = Object.fromEntries(Object.entries(payload).reverse());
    expect(Object.keys(reversed)).not.toEqual(Object.keys(payload));
    expect(digestPayload(reversed).checksum).toBe(base);
    const nested = { ...payload, event: Object.fromEntries(Object.entries(payload.event).reverse()) };
    expect(digestPayload(nested).checksum).toBe(base);
  });

  it("whitespace, pretty-printing, tabs, CRLF, a trailing newline", () => {
    expect(digestOfText(JSON.stringify(payload, null, 2))).toBe(base);
    expect(digestOfText(JSON.stringify(payload, null, "\t"))).toBe(base);
    expect(digestOfText(`${JSON.stringify(payload, null, 4).replace(/\n/g, "\r\n")}\r\n`)).toBe(base);
  });

  it("escaped versus literal characters", () => {
    const literal = JSON.stringify(payload);
    const escaped = literal.replace(/ë/g, "\\u00eb").replace(/A/g, "\\u0041").replace(/\//g, "\\/");
    expect(escaped).not.toBe(literal);
    expect(digestOfText(escaped)).toBe(base);
    // Upper- and lower-case hex in an escape.
    expect(digestOfText('{"a":"\\u00EB"}')).toBe(digestOfText('{"a":"\\u00eb"}'));
  });

  it("number spellings of the same value", () => {
    const one = digestOfText('{"n":1}');
    for (const spelling of ["1.0", "1.000", "1e0", "1E0", "10e-1", "0.1e1"]) expect(digestOfText(`{"n":${spelling}}`)).toBe(one);
    expect(digestOfText('{"n":1e2}')).toBe(digestOfText('{"n":100}'));
    expect(digestOfText('{"n":-0}')).toBe(digestOfText('{"n":0}'));
    expect(canonicalize(JSON.parse('{"n":-0}'))).toBe('{"n":0}');
  });
});

describe("any change of content must change the hash", () => {
  const payload = licencePayload();
  const base = digestPayload(payload).checksum;

  it("a value's type: \"1\" versus 1, true versus \"true\", null versus \"null\" versus absent", () => {
    const all = ['{"n":1}', '{"n":"1"}', '{"n":true}', '{"n":"true"}', '{"n":null}', '{"n":"null"}', "{}", '{"n":[1]}', '{"n":{"0":1}}', '{"n":[]}', '{"n":{}}', '{"n":""}', '{"n":0}', '{"n":false}'];
    const digests = all.map(digestOfText);
    expect(new Set(digests).size).toBe(all.length);
  });

  it("Unicode normalisation: precomposed ë versus e + combining diaeresis", () => {
    const nfc = licencePayload({ holderName: "Arb\u00ebr Hoxha" });
    const nfd = licencePayload({ holderName: "Arbe\u0308r Hoxha" });
    expect(nfc.holderName.normalize("NFC")).toBe(nfd.holderName.normalize("NFC"));
    expect(digestPayload(nfd).checksum).not.toBe(digestPayload(nfc).checksum);
  });

  it("look-alike characters: Latin a versus Cyrillic а, hyphen versus non-breaking hyphen, O versus 0", () => {
    expect(digestPayload(licencePayload({ holderName: "Arbër Hoxh\u0430" })).checksum).not.toBe(base);
    expect(digestPayload({ ...payload, licenceNumber: "OIK\u2011700001" }).checksum).not.toBe(base);
    expect(digestPayload({ ...payload, licenceNumber: "0IK-700001" }).checksum).not.toBe(base);
  });

  it("invisible changes: trailing space, leading space, double space, NBSP, zero-width space, BOM, case", () => {
    const names = ["Arbër Hoxha ", " Arbër Hoxha", "Arbër  Hoxha", "Arbër\u00a0Hoxha", "Arbër\u200b Hoxha", "\ufeffArbër Hoxha", "arbër hoxha", "Arbër Hoxha\n", "Arbër Hoxha\u0000"];
    const digests = names.map((holderName) => digestPayload({ ...payload, holderName }).checksum);
    expect(new Set([base, ...digests]).size).toBe(names.length + 1);
  });

  it("a key renamed, added (also empty, also __proto__), removed, or moved to another level", () => {
    const text = JSON.stringify(payload);
    expect(digestOfText(text.replace('"status"', '"Status"'))).not.toBe(base);
    expect(digestOfText(text.replace(/^\{/, '{"":"",'))).not.toBe(base);
    expect(digestOfText(text.replace(/^\{/, '{"__proto__":{"status":"revoked"},'))).not.toBe(base);
    expect(digestOfText(text.replace(/^\{/, '{"constructor":1,'))).not.toBe(base);
    const { status: _status, ...withoutStatus } = payload;
    void _status;
    expect(digestPayload(withoutStatus).checksum).not.toBe(base);
    expect(digestPayload({ ...withoutStatus, event: { ...payload.event, status: "active" } }).checksum).not.toBe(base);
  });

  it("__proto__ in the raw text is hashed as a key, not swallowed", () => {
    const a = digestOfText('{"a":1}');
    const b = digestOfText('{"__proto__":{"x":1},"a":1}');
    expect(b).not.toBe(a);
    expect(canonicalize(JSON.parse('{"a":1,"__proto__":{"x":1}}'))).toBe('{"__proto__":{"x":1},"a":1}');
  });

  it("array order and array versus object", () => {
    expect(digestOfText("[1,2]")).not.toBe(digestOfText("[2,1]"));
    expect(digestOfText('{"0":1,"1":2}')).not.toBe(digestOfText("[1,2]"));
  });
});

describe("inputs that cannot be canonicalised are refused, not hashed", () => {
  it("a number too large for a double (1e400 parses to Infinity)", () => {
    expect(JSON.parse('{"n":1e400}').n).toBe(Infinity);
    expect(() => digestPayload(JSON.parse('{"n":1e400}'))).toThrow();
    expect(() => digestPayload({ n: NaN })).toThrow();
  });

  it("a lone surrogate", () => {
    expect(() => digestPayload(JSON.parse('{"a":"\\ud800"}'))).toThrow();
    expect(() => digestPayload(JSON.parse('{"\\udc00":1}'))).toThrow();
  });

  it("undefined, a function, a cycle", () => {
    expect(() => digestPayload(undefined)).toThrow();
    expect(() => digestPayload(() => 1)).toThrow();
    const cycle: Record<string, unknown> = {};
    cycle.self = cycle;
    expect(() => digestPayload(cycle)).toThrow();
  });
});

describe("known limits of JSON itself (documented, not bugs of this code)", () => {
  it("LIMIT: duplicate keys in the raw text: the parser keeps the last one, so the first is never hashed or shown", () => {
    const text = '{"status":"revoked","holderName":"A","status":"active"}';
    expect(JSON.parse(text).status).toBe("active");
    expect(digestOfText(text)).toBe(digestOfText('{"holderName":"A","status":"active"}'));
  });

  it("LIMIT: integers beyond 2^53 collapse to the nearest double, so two different texts hash the same", () => {
    expect(digestOfText('{"n":9007199254740993}')).toBe(digestOfText('{"n":9007199254740992}'));
    // The licence payload therefore holds no numbers at all: every field is a string.
    const numbers: unknown[] = [];
    JSON.stringify(licencePayload(), (_key, value) => { if (typeof value === "number") numbers.push(value); return value; });
    expect(numbers).toEqual([]);
  });
});

describe("sameChecksum and recheck never turn 'nothing to compare' into a match", () => {
  const hash = digestPayload({ a: 1 }).checksum;

  it("compares without regard to letter case", () => {
    expect(sameChecksum(hash, hash.toUpperCase().replace("0X", "0x"))).toBe(true);
    expect(sameChecksum(hash, hash.toUpperCase())).toBe(true);
  });

  it("is false for null, undefined and empty values, also when both sides are empty", () => {
    expect(sameChecksum(null, null)).toBe(false);
    expect(sameChecksum(undefined, undefined)).toBe(false);
    expect(sameChecksum("", "")).toBe(false);
    expect(sameChecksum(hash, null)).toBe(false);
    expect(sameChecksum(null, hash)).toBe(false);
    expect(sameChecksum(hash, `${hash}00`)).toBe(false);
    expect(sameChecksum(hash, hash.slice(0, -2))).toBe(false);
  });

  it("recheck: an unread chain value is never a match", () => {
    expect(recheck({ a: 1 }, null, 1).match).toBe(false);
    expect(recheck({ a: 1 }, hash, 1).match).toBe(true);
    expect(recheck({ a: 2 }, hash, 1).match).toBe(false);
    expect(recheck({ a: "1" }, hash, 1).match).toBe(false);
    expect(recheck({ a: 1 }, hash, 1).registryClaim).toBeNull();
  });

  it("recheck: every single-character edit of a licence is caught", () => {
    const payload = licencePayload();
    const onChain = digestPayload(payload).checksum;
    const text = JSON.stringify(payload);
    let checked = 0;
    for (let i = 0; i < text.length; i += 1) {
      const edited = `${text.slice(0, i)}${text[i] === "x" ? "y" : "x"}${text.slice(i + 1)}`;
      let parsed: unknown;
      try {
        parsed = JSON.parse(edited);
      } catch {
        continue; // not JSON any more: nothing to present
      }
      checked += 1;
      expect(recheck(parsed, onChain, 1).match, `edit at ${i}: ${edited}`).toBe(false);
    }
    expect(checked).toBeGreaterThan(100);
  });
});
