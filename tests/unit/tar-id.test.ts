/** TAR ids: both Registry spellings are accepted, everything else is refused. */
import { describe, expect, it } from "vitest";
import { isTarId, parseTarId, sameTar, tarIdSpellings } from "@/lib/registry/tar-id";

const HEX = "e7f1725e7734ce288f8367e1bb143e90bb3f0512";
const BARE = `urn:tar:eip155.31337:${HEX}`;
const WITH_0X = `urn:tar:eip155.31337:0x${HEX}`;

describe("parseTarId", () => {
  it("accepts the id with and without 0x and gives the same contract", () => {
    expect(parseTarId(BARE)).toEqual({ chainId: 31337, contract: `0x${HEX}` });
    expect(parseTarId(WITH_0X)).toEqual({ chainId: 31337, contract: `0x${HEX}` });
  });

  it("lower-cases upper-case and mixed-case hex", () => {
    expect(parseTarId(`urn:tar:eip155.31337:${HEX.toUpperCase()}`).contract).toBe(`0x${HEX}`);
    expect(parseTarId(`urn:tar:eip155.31337:0x${HEX.toUpperCase()}`).contract).toBe(`0x${HEX}`);
    expect(parseTarId("urn:tar:eip155.31337:0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266").contract)
      .toBe("0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266");
  });

  it("reads another chain id as that chain, never as this one", () => {
    expect(parseTarId(`urn:tar:eip155.1:${HEX}`).chainId).toBe(1);
    expect(parseTarId(`urn:tar:eip155.127823:0x${HEX}`).chainId).toBe(127823);
    expect(parseTarId(`urn:tar:eip155.313370:${HEX}`).chainId).not.toBe(31337);
    expect(parseTarId(`urn:tar:eip155.${"9".repeat(400)}:${HEX}`).chainId).not.toBe(31337);
  });

  const garbage: [string, string][] = [
    ["empty", ""],
    ["plain text", "hello"],
    ["only the address", HEX],
    ["0x address", `0x${HEX}`],
    ["a URL", `http://localhost:8080/api/v1/TAR/${BARE}`],
    ["39 hex digits", BARE.slice(0, -1)],
    ["41 hex digits", `${BARE}0`],
    ["a non-hex digit", `${BARE.slice(0, -1)}g`],
    ["trailing text", `${BARE}:1`],
    ["trailing version", `${BARE}:2`],
    ["trailing space", `${BARE} `],
    ["leading space", ` ${BARE}`],
    ["trailing newline", `${BARE}\n`],
    ["trailing CRLF", `${BARE}\r\n`],
    ["a second line", `${BARE}\nurn:tar:eip155.31337:${"0".repeat(40)}`],
    ["trailing NUL", `${BARE}\u0000`],
    ["trailing slash", `${BARE}/`],
    ["path trick", `${BARE}/../../swagger`],
    ["query", `${BARE}?x=1`],
    ["fragment", `${BARE}#x`],
    ["double 0x", `urn:tar:eip155.31337:0x0x${HEX}`],
    ["0X prefix", `urn:tar:eip155.31337:0X${HEX}`],
    ["upper-case scheme", BARE.toUpperCase()],
    ["no chain id", `urn:tar:eip155.:${HEX}`],
    ["negative chain id", `urn:tar:eip155.-31337:${HEX}`],
    ["fractional chain id", `urn:tar:eip155.31337.0:${HEX}`],
    ["hex chain id", `urn:tar:eip155.0x7a69:${HEX}`],
    ["chain id with exponent", `urn:tar:eip155.3e4:${HEX}`],
    ["full-width digits in the chain id", `urn:tar:eip155.３１３３７:${HEX}`],
    ["Arabic-Indic digits in the chain id", `urn:tar:eip155.٣١:${HEX}`],
    ["full-width hex", `urn:tar:eip155.31337:${"Ａ".repeat(40)}`],
    ["colon instead of dot", `urn:tar:eip155:31337:${HEX}`],
    ["another namespace", `urn:tar:solana.31337:${HEX}`],
    ["percent-encoded", encodeURIComponent(BARE)],
  ];
  it.each(garbage)("refuses %s", (_name, id) => {
    expect(isTarId(id)).toBe(false);
    expect(() => parseTarId(id)).toThrow();
  });

  it("isTarId is false for non-strings", () => {
    for (const v of [null, undefined, 1, {}, [], [BARE], { toString: () => BARE }]) expect(isTarId(v)).toBe(false);
  });

  it("OBSERVATION: leading zeros in the chain id are an alias of the same record, never of another one", () => {
    const alias = `urn:tar:eip155.0031337:${HEX}`;
    expect(isTarId(alias)).toBe(true);
    expect(parseTarId(alias)).toEqual(parseTarId(BARE));
  });
});

describe("sameTar and tarIdSpellings", () => {
  it("sameTar ignores spelling but not chain or address", () => {
    expect(sameTar(BARE, WITH_0X)).toBe(true);
    expect(sameTar(BARE, `urn:tar:eip155.31337:${HEX.toUpperCase()}`)).toBe(true);
    expect(sameTar(BARE, `urn:tar:eip155.1:${HEX}`)).toBe(false);
    expect(sameTar(BARE, `urn:tar:eip155.31337:${HEX.slice(0, -1)}3`)).toBe(false);
    expect(sameTar(BARE, "garbage")).toBe(false);
    expect(sameTar("garbage", "garbage")).toBe(false);
    expect(sameTar("", "")).toBe(false);
  });

  it("tarIdSpellings tries the exact id first, then both normalised forms, without duplicates", () => {
    expect(tarIdSpellings(BARE)).toEqual([BARE, WITH_0X]);
    expect(tarIdSpellings(WITH_0X)).toEqual([WITH_0X, BARE]);
    const upper = `urn:tar:eip155.31337:${HEX.toUpperCase()}`;
    expect(tarIdSpellings(upper)).toEqual([upper, BARE, WITH_0X]);
    expect(() => tarIdSpellings(`${BARE}/../x`)).toThrow();
  });
});
