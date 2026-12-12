/**
 * Cross-implementation fixtures for the iOS verification core (ios/LicencaKit).
 *
 *   npx tsx scripts/ios-fixtures.ts
 *
 * Imports the REAL TypeScript functions (canonical, tar-id, chain, verify, the browser's api.ts)
 * and writes JSON fixtures into ios/LicencaKit/Tests/LicencaKitTests/Fixtures/. The Swift tests
 * run the Swift port on the same inputs and must give the same answers.
 *
 * READ ONLY. The verification scenarios are recorded by READING the running app at
 * http://localhost:3000 (its public reads, its read-only RPC relay and the open licence list); the
 * script never writes to a Registry or the chain. Synthetic scenarios (tampered, untrusted, chain
 * down, withdrawn, ...) are derived from those recordings, and their expected results come from
 * running the TypeScript verifier on the derived recordings, never from hand-written expectations.
 *
 * It refuses any request to a host other than localhost.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { getContractAddress, keccak256, toBytes, type Address as ViemAddress } from "viem";
import { browserVerifierDeps, historyInBrowser, lookupLicenceNumber, parseCredentialFile } from "../src/lib/client/api";
import { profileShapeFor, walletFromDid } from "../src/lib/licence/profile";
import { credentialFileSchema, licencePayloadSchema, todayDate } from "../src/lib/licence/types";
import { verifyLicence, type PresentedCredential, type VerificationResult } from "../src/lib/licence/verify";
import { withdrawalPayloadSchema } from "../src/lib/licence/withdrawal";
import { canonicalize, digestPayload, sameChecksum } from "../src/lib/registry/canonical";
import { deploymentNonce } from "../src/lib/registry/chain";
import { isTarId, parseTarId, sameTar, tarIdSpellings, type Address } from "../src/lib/registry/tar-id";

const BASE = "http://localhost:3000";
const OUT = path.join(process.cwd(), "ios/LicencaKit/Tests/LicencaKitTests/Fixtures");
mkdirSync(OUT, { recursive: true });

function write(name: string, value: unknown) {
  writeFileSync(path.join(OUT, name), `${JSON.stringify(value, null, 2)}\n`);
  console.log(`wrote ${name}`);
}

// api.ts builds absolute URLs from window.location.origin.
(globalThis as unknown as { window: unknown }).window = { location: { origin: BASE } };

// ---------------------------------------------------------------------------------------------
// Recording and replaying fetch

type Exchange = { status: number; body: string } | { network: true };
interface Recording {
  http: Record<string, Exchange>;
  rpc: Record<string, Exchange>;
  /** Used for any HTTP request not in `http`. */
  httpFallback?: Exchange;
  /** Used for any RPC call not in `rpc`. */
  rpcFallback?: Exchange;
}

const realFetch = globalThis.fetch;
let mode: { kind: "record"; rec: Recording } | { kind: "replay"; rec: Recording; misses: string[] } | null = null;

function lowerStrings(v: unknown): unknown {
  if (typeof v === "string") return v.toLowerCase();
  if (Array.isArray(v)) return v.map(lowerStrings);
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, lowerStrings(x)]));
  return v;
}

/** `<method> <JCS of params, every string lower-cased>`. The Swift mock builds the same key. */
function rpcKeyOf(bodyText: string): string {
  const call = JSON.parse(bodyText) as { method: string; params?: unknown[] };
  return `${call.method} ${canonicalize(lowerStrings(call.params ?? []))}`;
}

/** `<METHOD> <percent-decoded path and query>`. */
function httpKeyOf(method: string, url: URL): string {
  const raw = url.pathname + url.search;
  let decoded = raw;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    /* keep raw */
  }
  return `${method.toUpperCase()} ${decoded}`;
}

globalThis.fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
  const isReq = typeof input === "object" && "url" in input && !(input instanceof URL);
  const url = new URL(isReq ? (input as Request).url : String(input), BASE);
  if (url.hostname !== "localhost" && url.hostname !== "127.0.0.1") throw new Error(`refusing non-local request to ${url.host}`);
  const method = (init?.method ?? (isReq ? (input as Request).method : "GET")).toUpperCase();
  let bodyText = "";
  if (init?.body !== undefined && init.body !== null) bodyText = String(init.body);
  else if (isReq) bodyText = await (input as Request).clone().text();
  const isRpc = url.pathname === "/api/rpc";
  const key = isRpc ? rpcKeyOf(bodyText) : httpKeyOf(method, url);
  if (!isRpc && method !== "GET") throw new Error(`refusing ${method} ${url.pathname}: this script only reads`);

  if (!mode) throw new Error(`fetch outside a recording: ${key}`);
  if (mode.kind === "record") {
    const store = isRpc ? mode.rec.rpc : mode.rec.http;
    let res: Response;
    try {
      res = await realFetch(url, { method, body: isRpc ? bodyText : undefined, headers: isRpc ? { "Content-Type": "application/json" } : undefined, cache: "no-store" });
    } catch (err) {
      store[key] = { network: true };
      throw err;
    }
    const text = await res.text();
    store[key] = { status: res.status, body: text };
    return new Response(text, { status: res.status, headers: { "Content-Type": res.headers.get("content-type") ?? "application/json" } });
  }

  const rec = mode.rec;
  const found = (isRpc ? rec.rpc[key] : rec.http[key]) ?? (isRpc ? rec.rpcFallback : rec.httpFallback);
  if (!found) {
    mode.misses.push(key);
    throw new TypeError("fetch failed");
  }
  if ("network" in found) throw new TypeError("fetch failed");
  let text = found.body;
  if (isRpc && found.status === 200) {
    // Answer with the id of this request, like a node does.
    try {
      const parsed = JSON.parse(text) as Record<string, unknown>;
      if (parsed && typeof parsed === "object" && "jsonrpc" in parsed) text = JSON.stringify({ ...parsed, id: (JSON.parse(bodyText) as { id: unknown }).id });
    } catch {
      /* keep */
    }
  }
  return new Response(text, { status: found.status, headers: { "Content-Type": "application/json" } });
};

async function recording<T>(rec: Recording, run: () => Promise<T>): Promise<T> {
  mode = { kind: "record", rec };
  try {
    return await run();
  } finally {
    mode = null;
  }
}

async function replaying<T>(rec: Recording, run: () => Promise<T>): Promise<{ value: T; misses: string[] }> {
  const m = { kind: "replay" as const, rec, misses: [] as string[] };
  mode = m;
  try {
    return { value: await run(), misses: m.misses };
  } finally {
    mode = null;
  }
}

async function runVerify(tarId: string, now: Date, presented?: PresentedCredential): Promise<VerificationResult> {
  const deps = await browserVerifierDeps();
  return verifyLicence(tarId, { ...deps, now: () => now }, presented);
}

async function runHistory(tarId: string): Promise<unknown> {
  try {
    return { entries: await historyInBrowser(tarId) };
  } catch (err) {
    const e = err as { name?: string; failure?: string };
    return { error: e?.name ?? "Error", failure: e?.failure ?? null };
  }
}

// ---------------------------------------------------------------------------------------------
// 1. Pure functions

function jcsFixtures() {
  const inputs: { name: string; json: string }[] = [
    { name: "unicode name", json: `{"holderName":"Arbër Çollaku","licenceNumber":"OIK-100001"}` },
    { name: "albanian letters", json: `{"name":"Çitaku Gërvalla Ëë Çç ’"}` },
    { name: "nested and unsorted", json: `{"z":{"b":[3,2,{"y":true,"x":null}],"a":"x"},"a":[],"m":{}}` },
    { name: "integers", json: `{"a":0,"b":-1,"c":180,"d":9007199254740991,"e":9007199254740993,"f":12345678901234567890}` },
    { name: "large integer exponent", json: `[1e21,1e20,123456789012345678901234567890,100000000000000000000]` },
    { name: "fractions", json: `[1.5,0.1,-0.5,1.1,3.141592653589793,0.30000000000000004]` },
    { name: "small numbers", json: `[1e-7,0.000001,1.5e-7,5e-324,2.2250738585072014e-308]` },
    { name: "big doubles", json: `[1.7976931348623157e308,4.5e300,1e100]` },
    { name: "negative zero", json: `[-0,0,-0.0]` },
    { name: "exponent forms", json: `[1E3,2e+2,25e-1,0.0e0]` },
    { name: "escapes", json: `{"s":"quote \\" backslash \\\\ slash \\/ tab \\t nl \\n cr \\r bs \\b ff \\f"}` },
    { name: "control chars", json: `{"s":"\\u0000\\u0001\\u001f\\u007f\\u0080"}` },
    { name: "line separators", json: `{"s":"\\u2028\\u2029 é \\u00e9"}` },
    { name: "emoji and surrogate pair escapes", json: `{"s":"😀 \\ud83d\\ude00"}` },
    { name: "key order by utf16", json: `{"é":1,"z":2,"a":3,"€":4,"😀":5,"\\ufb33":6,"Z":7,"10":8,"9":9,"":10}` },
    { name: "rfc8785 sample", json: `{"numbers":[333333333.33333329,1E30,4.50,2e-3,0.000000000000000000000000001],"string":"\\u20ac$\\u000F\\u000aA'\\u0042\\u0022\\u005c\\\\\\"\\/","literals":[null,true,false]}` },
    { name: "top-level string", json: `"Arbër"` },
    { name: "top-level number", json: `42` },
    { name: "top-level null", json: `null` },
    { name: "top-level array", json: `[true,false,null,"x",[]]` },
    { name: "duplicate keys keep last", json: `{"a":1,"a":2,"b":{"c":1,"c":"two"}}` },
    { name: "whitespace in input", json: ` { "b" : 1 ,  "a" : "x" } ` },
    { name: "lone surrogate is refused", json: `{"s":"\\ud800"}` },
    { name: "infinity is refused", json: `[1e400]` },
    { name: "negative infinity is refused", json: `{"x":-1e400}` },
  ];
  return inputs.map(({ name, json }) => {
    try {
      const value = JSON.parse(json) as unknown;
      const d = digestPayload(value);
      return { name, json, canonical: d.canonical, checksum: d.checksum, bytes: d.bytes };
    } catch (err) {
      return { name, json, error: (err as Error).message };
    }
  });
}

function keccakFixtures() {
  const a = (n: number) => "a".repeat(n);
  const texts = ["", "abc", "Arbër Çollaku", a(135), a(136), a(137), a(271), a(272), a(273), "The quick brown fox jumps over the lazy dog"];
  const bytes = Array.from({ length: 1000 }, (_, i) => i % 251);
  return [
    ...texts.map((t) => ({ hexInput: `0x${Buffer.from(t, "utf8").toString("hex")}`, label: t.length > 40 ? `${t.length} x '${t[0]}'` : t, hash: keccak256(toBytes(t)) })),
    { hexInput: `0x${Buffer.from(bytes).toString("hex")}`, label: "1000 bytes i % 251", hash: keccak256(Uint8Array.from(bytes)) },
  ];
}

const WALLETS = ["0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266", "0x70997970c51812dc3a010c7d01b50e0d17dc79c8"] as const;

function addressFixtures() {
  const nonces = [0, 1, 2, 15, 16, 55, 56, 127, 128, 129, 255, 256, 1000, 65535, 65536, 16777215, 16777216, 4294967295, 4294967296, 9007199254740991];
  const derivations = WALLETS.flatMap((from) =>
    nonces.map((nonce) => ({ from, nonce, address: getContractAddress({ from: from as ViemAddress, nonce: BigInt(nonce) }).toLowerCase() })));
  const lookups: { deployer: string; contract: string; transactionCount: number; nonce: number | null }[] = [];
  const add = (deployer: string, contract: string, transactionCount: number) =>
    lookups.push({ deployer, contract, transactionCount, nonce: deploymentNonce(deployer as Address, contract as Address, transactionCount) });
  const at = (from: string, n: number) => getContractAddress({ from: from as ViemAddress, nonce: BigInt(n) }).toLowerCase();
  add(WALLETS[0], at(WALLETS[0], 0), 16);
  add(WALLETS[0], at(WALLETS[0], 15), 16);
  add(WALLETS[0], at(WALLETS[0], 16), 16); // not yet deployed: nonce must be < transactionCount
  add(WALLETS[0], at(WALLETS[0], 16), 17);
  add(WALLETS[0], at(WALLETS[0], 3).toUpperCase().replace("0X", "0x"), 10); // letter case of the contract does not matter
  add(WALLETS[0], at(WALLETS[1], 3), 50); // another wallet's contract
  add(WALLETS[1], at(WALLETS[1], 3), 50);
  add(WALLETS[1], at(WALLETS[1], 3), 3);
  add(WALLETS[1], at(WALLETS[1], 3), 0);
  add(WALLETS[1], "0x00000000000000000000000000000000000000aa", 100);
  add(WALLETS[0].toUpperCase().replace("0X", "0x"), at(WALLETS[0], 7), 8);
  return { derivations, lookups };
}

function tarIdFixtures() {
  const ids = [
    "urn:tar:eip155.31337:9fe46736679d2d9a65f0992f2272de9f3c7fa6e0",
    "urn:tar:eip155.31337:0x9fe46736679d2d9a65f0992f2272de9f3c7fa6e0",
    "urn:tar:eip155.31337:9FE46736679D2D9A65F0992F2272DE9F3C7FA6E0",
    "urn:tar:eip155.31337:0X9fe46736679d2d9a65f0992f2272de9f3c7fa6e0",
    "urn:tar:eip155.42793:0x9fe46736679d2d9a65f0992f2272de9f3c7fa6e0",
    "urn:tar:eip155.031337:9fe46736679d2d9a65f0992f2272de9f3c7fa6e0",
    "URN:TAR:EIP155.31337:9fe46736679d2d9a65f0992f2272de9f3c7fa6e0",
    "urn:tar:eip155.31337:9fe46736679d2d9a65f0992f2272de9f3c7fa6e",
    "urn:tar:eip155.31337:9fe46736679d2d9a65f0992f2272de9f3c7fa6e0a",
    "urn:tar:eip155.31337:9fe46736679d2d9a65f0992f2272de9f3c7fa6g0",
    "urn:tar:eip155.:9fe46736679d2d9a65f0992f2272de9f3c7fa6e0",
    "urn:tar:eip155.31337:9fe46736679d2d9a65f0992f2272de9f3c7fa6e0\n",
    " urn:tar:eip155.31337:9fe46736679d2d9a65f0992f2272de9f3c7fa6e0",
    "urn:tar:eip155.1x:9fe46736679d2d9a65f0992f2272de9f3c7fa6e0",
    "urn:tar:eip155.31337:0x0x9fe46736679d2d9a65f0992f2272de9f3c7fa6",
    "urn:tar:eip155.99999999999999999999:9fe46736679d2d9a65f0992f2272de9f3c7fa6e0",
    "",
    "OIK-100001",
  ];
  const parsed = ids.map((id) => {
    const ok = isTarId(id);
    if (!ok) return { id, isTarId: false };
    const p = parseTarId(id);
    return { id, isTarId: true, chainId: p.chainId, contract: p.contract, spellings: tarIdSpellings(id) };
  });
  const pairs: [string, string][] = [
    [ids[0], ids[1]], [ids[0], ids[2]], [ids[0], ids[4]], [ids[0], ids[5]], [ids[0], ids[3]], [ids[1], ids[2]],
    [ids[0], "urn:tar:eip155.31337:e7f1725e7734ce288f8367e1bb143e90bb3f0512"], [ids[0], ids[0]], ["", ""],
    [ids[15], "urn:tar:eip155.99999999999999999998:9fe46736679d2d9a65f0992f2272de9f3c7fa6e0"],
  ];
  return { parsed, same: pairs.map(([a, b]) => ({ a, b, same: sameTar(a, b) })) };
}

function checksumCompareFixtures() {
  const cases: [string | null, string | null][] = [
    ["0xABCDEF", "0xabcdef"], ["0xabc", "0xabd"], [null, "0xabc"], ["", ""], ["0xAbC", "0XaBc"], ["abc", "0xabc"],
  ];
  return cases.map(([a, b]) => ({ a, b, same: sameChecksum(a, b) }));
}

function schemaFixtures() {
  const base = {
    "@context": "urn:tar:eip155.31337:e7f1725e7734ce288f8367e1bb143e90bb3f0512",
    "@type": "NursingLicence", licenceNumber: "OIK-100001", holderName: "Arbër Çollaku", profession: "nurse",
    status: "active", validFrom: "2025-03-10", validUntil: "2030-03-09", event: { type: "issued", date: "2025-03-10T09:00:00Z" },
  } as Record<string, unknown>;
  const doctor = {
    ...base, "@context": "urn:tar:eip155.31337:71c95911e9a5d330f4d621842ec243ee1343292e", "@type": "MedicalLicence",
    licenceNumber: "OMK-100003", holderName: "Besnik Kelmendi", profession: "specialist_doctor", specialty: "paediatrics",
  } as Record<string, unknown>;
  const v = (name: string, patch: Record<string, unknown>, from = base, drop: string[] = []) => {
    const value: Record<string, unknown> = { ...from, ...patch };
    for (const d of drop) delete value[d];
    return { name, value };
  };
  const licence = [
    v("nurse", {}),
    v("doctor specialist", {}, doctor),
    v("general doctor", { profession: "doctor" }, doctor, ["specialty"]),
    v("specialist without specialty", {}, doctor, ["specialty"]),
    v("doctor with specialty", { profession: "doctor" }, doctor),
    v("nurse with specialty", { specialty: "paediatrics" }),
    v("unknown specialty", { specialty: "dentistry" }, doctor),
    v("specialty null", { specialty: null }, doctor),
    v("number prefix of other chamber", { licenceNumber: "OMK-100001" }),
    v("profession of other chamber", { profession: "doctor" }),
    v("unknown type", { "@type": "Diploma" }),
    v("bad number", { licenceNumber: "OIK-10001" }),
    v("lower-case number", { licenceNumber: "oik-100001" }),
    v("number with full-width digits", { licenceNumber: "OIK-１００００１" }),
    v("30 February", { validFrom: "2026-02-30" }),
    v("29 February leap", { validFrom: "2024-02-29" }),
    v("29 February non-leap", { validFrom: "2025-02-29" }),
    v("1900-02-29", { validFrom: "1900-02-29" }),
    v("2000-02-29", { validFrom: "2000-02-29" }),
    v("month 13", { validUntil: "2030-13-01" }),
    v("day 00", { validUntil: "2030-01-00" }),
    v("date with time", { validUntil: "2030-01-01T00:00:00Z" }),
    v("year 0000", { validFrom: "0000-01-01" }),
    v("name trailing space", { holderName: "Arbër Çollaku " }),
    v("name double space", { holderName: "Arbër  Çollaku" }),
    v("name too short", { holderName: "Ab" }),
    v("name exactly 3", { holderName: "Abe" }),
    v("name 80", { holderName: "A".repeat(80) }),
    v("name 81", { holderName: "A".repeat(81) }),
    v("name with apostrophes and hyphen", { holderName: "D’Angelo O'Neil-Smith Jr." }),
    v("name starting with space", { holderName: " Arbër" }),
    v("name starting with dot", { holderName: ".Arbër" }),
    v("name with digit", { holderName: "Arbër 2" }),
    v("name with combining mark", { holderName: "Arbër Hoxha" }),
    v("name starting with combining mark", { holderName: "̈Arber" }),
    v("name with tab", { holderName: "Arbër\tHoxha" }),
    v("name with nbsp", { holderName: "Arbër Hoxha" }),
    v("name cyrillic", { holderName: "Љиљана Петровић" }),
    v("name emoji", { holderName: "Arbër 😀" }),
    v("name astral letter", { holderName: "𝐀rbër" }),
    v("status unknown", { status: "expired" }),
    v("status revoked", { status: "revoked", event: { type: "revoked", date: "2026-01-01T00:00:00Z", reason: "disciplinary_decision" } }),
    v("event bad date", { event: { type: "issued", date: "2025-03-10T09:00:00.000Z" } }),
    v("event extra field", { event: { type: "issued", date: "2025-03-10T09:00:00Z", note: "x" } }),
    v("event bad reason", { event: { type: "suspended", date: "2025-03-10T09:00:00Z", reason: "other" } }),
    v("event reason null", { event: { type: "issued", date: "2025-03-10T09:00:00Z", reason: null } }),
    v("event not an object", { event: "issued" }),
    v("extra field", { personalNumber: "1234567890" }),
    v("missing field", {}, base, ["validUntil"]),
    v("context not a string", { "@context": ["x"] }),
    v("context any string", { "@context": "anything" }),
    v("number is a number", { licenceNumber: 100001 }),
    { name: "not an object", value: ["x"] },
    { name: "null", value: null },
  ];
  const notice = {
    "@context": "urn:tar:eip155.31337:5fbdb2315678afecb367f032d93f642f64180aa3", "@type": "LicenceWithdrawal",
    licence: "urn:tar:eip155.31337:9fe46736679d2d9a65f0992f2272de9f3c7fa6e0", date: "2026-11-25T10:00:00Z", category: "court_order",
  } as Record<string, unknown>;
  const n = (name: string, patch: Record<string, unknown>, drop: string[] = []) => v(name, patch, notice, drop);
  const withdrawal = [
    n("notice", {}),
    n("notice 0x licence id", { licence: "urn:tar:eip155.31337:0x9fe46736679d2d9a65f0992f2272de9f3c7fa6e0" }),
    n("notice with name", { holderName: "Arbër" }),
    n("notice bad category", { category: "other" }),
    n("notice bad type", { "@type": "Withdrawal" }),
    n("notice context not a tar", { "@context": "https://example" }),
    n("notice licence not a tar", { licence: "OIK-100001" }),
    n("notice date without Z", { date: "2026-11-25T10:00:00" }),
    n("notice missing category", {}, ["category"]),
  ];
  const profile = {
    "@id": "https://licenca.example/tar-profile/nursing-licence/v1",
    "schema:organization": {
      "@id": "https://licenca.example/issuer/kosovo-chamber-of-nurses",
      "schema:name": { sq: "Oda", en: "Chamber" },
      "tar:organization_key": { "tar:public_key": "did:pkh:eip155:31337:0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266", "tar:issued": "2026-11-25" },
    },
    "schema:title": "extra keys are allowed",
  };
  const profiles = [
    { name: "nurses profile", value: profile },
    { name: "doctors uri", value: { ...profile, "@id": "https://licenca.example/tar-profile/medical-licence/v1" } },
    { name: "missing issued", value: { ...profile, "schema:organization": { ...profile["schema:organization"], "tar:organization_key": { "tar:public_key": "x" } } } },
    { name: "name not object", value: { ...profile, "schema:organization": { ...profile["schema:organization"], "schema:name": "Oda" } } },
    { name: "org id missing", value: { ...profile, "schema:organization": { "schema:name": { sq: "a", en: "b" }, "tar:organization_key": profile["schema:organization"]["tar:organization_key"] } } },
  ].map(({ name, value }) => ({
    name, value,
    oik: profileShapeFor("oik").safeParse(value).success,
    omk: profileShapeFor("omk").safeParse(value).success,
  }));
  const dids = [
    "did:pkh:eip155:31337:0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266",
    "did:pkh:eip155:31337:0xF39Fd6e51aad88F6F4ce6aB8827279cffFb92266",
    "did:pkh:eip155:1:0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266",
    "did:pkh:eip155::0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266",
    "did:pkh:eip155:31337:f39fd6e51aad88f6f4ce6ab8827279cfffb92266",
    "did:pkh:eip155:31337:0xf39fd6e51aad88f6f4ce6ab8827279cfffb9226",
    "did:pkh:eip155:31337:0Xf39fd6e51aad88f6f4ce6ab8827279cfffb92266",
  ].map((did) => ({ did, wallet: walletFromDid(did) }));
  const credentialTexts = [
    JSON.stringify({ format: "licenca.credential/v1", id: "urn:tar:eip155.31337:9fe46736679d2d9a65f0992f2272de9f3c7fa6e0", version: 1, data: base }),
    JSON.stringify({ format: "licenca.credential/v1", id: "urn:tar:eip155.31337:9fe46736679d2d9a65f0992f2272de9f3c7fa6e0", version: 2, data: null, extra: 1 }),
    JSON.stringify({ format: "licenca.credential/v1", id: "urn:tar:eip155.31337:9fe46736679d2d9a65f0992f2272de9f3c7fa6e0", version: 1 }),
    JSON.stringify({ format: "licenca.credential/v2", id: "urn:tar:eip155.31337:9fe46736679d2d9a65f0992f2272de9f3c7fa6e0", version: 1, data: {} }),
    JSON.stringify({ format: "licenca.credential/v1", id: "not a tar", version: 1, data: {} }),
    JSON.stringify({ format: "licenca.credential/v1", id: "urn:tar:eip155.31337:9fe46736679d2d9a65f0992f2272de9f3c7fa6e0", version: 0, data: {} }),
    JSON.stringify({ format: "licenca.credential/v1", id: "urn:tar:eip155.31337:9fe46736679d2d9a65f0992f2272de9f3c7fa6e0", version: 1.5, data: {} }),
    JSON.stringify({ format: "licenca.credential/v1", id: "urn:tar:eip155.31337:9fe46736679d2d9a65f0992f2272de9f3c7fa6e0", version: "1", data: {} }),
    `{"format":"licenca.credential/v1","id":"urn:tar:eip155.31337:9fe46736679d2d9a65f0992f2272de9f3c7fa6e0","version":9007199254740992,"data":{}}`,
    `{"format":"licenca.credential/v1","id":"urn:tar:eip155.31337:9fe46736679d2d9a65f0992f2272de9f3c7fa6e0","version":3.0,"data":[1]}`,
    "not json",
    "[]",
    "null",
  ];
  const credentials = credentialTexts.map((text) => {
    const parsed = parseCredentialFile(text);
    return { text, parsed, schemaOnly: (() => { try { return credentialFileSchema.safeParse(JSON.parse(text)).success; } catch { return false; } })() };
  });
  return {
    licence: licence.map(({ name, value }) => ({ name, value, valid: licencePayloadSchema.safeParse(value).success })),
    withdrawal: withdrawal.map(({ name, value }) => ({ name, value, valid: withdrawalPayloadSchema.safeParse(value).success })),
    profiles, dids, credentials,
  };
}

function todayFixtures() {
  const instants = [
    "2026-11-25T22:59:59Z", "2026-11-25T23:00:00Z", // CET (UTC+1)
    "2025-09-30T21:59:59Z", "2025-09-30T22:00:00Z", // CEST (UTC+2)
    "2026-03-29T00:59:59Z", "2026-03-29T01:00:00Z", "2026-03-28T23:00:00Z", // DST starts 29 March 2026 01:00 UTC
    "2026-10-25T00:59:59Z", "2026-10-25T01:00:00Z", "2026-10-24T22:00:00Z", // DST ends 25 October 2026
    "2024-02-28T23:00:00Z", "2026-12-31T23:00:00Z", "2026-12-31T22:59:59.999Z",
  ];
  return instants.map((iso) => ({ instant: iso, today: todayDate(new Date(iso)) }));
}

// ---------------------------------------------------------------------------------------------
// 2. Recorded verification scenarios

interface Scenario {
  name: string;
  note: string;
  /** Recorded from the running stack, or derived from a recording. */
  origin: "recorded" | "synthetic";
  tarId: string;
  now: string;
  presented: PresentedCredential | null;
  recording: Recording;
  expected: VerificationResult;
  /** historyInBrowser on the same recording: { entries } or { error, failure }; null when not computed. */
  expectedHistory: unknown;
}

const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
const ok = (body: unknown, status = 200): Exchange => ({ status, body: typeof body === "string" ? body : JSON.stringify(body) });
const rpcOk = (result: string): Exchange => ok({ jsonrpc: "2.0", id: 1, result });
const word = (hex: string) => hex.replace(/^0x/, "").padStart(64, "0");
const tarKey = (id: string) => `GET /api/tar/${id}`;
const callKey = (to: string, data: string) => `eth_call ${canonicalize(lowerStrings([{ data, to }, "latest"]))}`;
const codeKey = (a: string) => `eth_getCode ${canonicalize(lowerStrings([a, "latest"]))}`;
const countKey = (a: string) => `eth_getTransactionCount ${canonicalize(lowerStrings([a, "latest"]))}`;
const SEL = { getChecksum: "0x4c9c2757", totalVersions: "0x0644f83a", owner: "0x8da5cb5b" };
const checksumCall = (contract: string, version: number) => callKey(contract, `${SEL.getChecksum}${word((version - 1).toString(16))}`);

function bodyOf(rec: Recording, key: string): unknown {
  const ex = rec.http[key];
  if (!ex || "network" in ex) throw new Error(`no recorded body for ${key}`);
  return JSON.parse(ex.body);
}

async function scenario(
  base: Omit<Scenario, "expected" | "expectedHistory">, opts: { history?: boolean; allowMisses?: boolean } = {},
): Promise<Scenario> {
  const { value: expected, misses } = await replaying(base.recording, () => runVerify(base.tarId, new Date(base.now), base.presented ?? undefined));
  if (misses.length && !opts.allowMisses) throw new Error(`scenario ${base.name}: replay missed ${misses.join(", ")}`);
  let expectedHistory: unknown = null;
  if (opts.history) {
    const h = await replaying(base.recording, () => runHistory(base.tarId));
    if (h.misses.length === 0) expectedHistory = h.value;
  }
  console.log(`  ${base.name}: ${expected.verdict} / ${expected.reason}${misses.length ? ` (misses: ${misses.length})` : ""}`);
  return { ...base, expected, expectedHistory };
}

interface LicenceRow { id: string; version: number; issuer: string; data: { licenceNumber: string; status: string } }

async function main() {
  write("jcs.json", jcsFixtures());
  write("keccak.json", keccakFixtures());
  write("addresses.json", addressFixtures());
  write("tar-ids.json", tarIdFixtures());
  write("checksum-compare.json", checksumCompareFixtures());
  write("schemas.json", schemaFixtures());
  write("today.json", todayFixtures());

  const now = new Date(Math.floor(Date.now() / 1000) * 1000);
  const nowIso = now.toISOString();

  // The licences in the register (the open GET; read only).
  // The office list needs the system actor: run with `npx tsx --env-file-if-exists=.env` and the app
  // on a loopback PUBLIC_BASE_URL, as for the seed.
  const token = process.env.SERVICE_TOKEN ?? "";
  const list: { licences: LicenceRow[] } = { licences: [] };
  for (const chamber of ["oik", "omk"]) {
    const listed = await realFetch(`${BASE}/api/issuer/licences?issuer=${chamber}`, { cache: "no-store", headers: token ? { Authorization: `Bearer ${token}` } : undefined });
    if (!listed.ok) throw new Error(`the office list answered ${listed.status}: SERVICE_TOKEN must be set (run with --env-file-if-exists=.env) and the app must run with PUBLIC_BASE_URL empty or loopback`);
    list.licences.push(...((await listed.json()) as { licences: LicenceRow[] }).licences);
  }
  console.log(`register holds ${list.licences.length} licences`);

  const scenarios: Scenario[] = [];
  const live: { number: string; id: string; issuer: string; version: number; verdict: string; reason: string }[] = [];
  const recordedById = new Map<string, Recording>();

  for (const row of list.licences) {
    const rec: Recording = { http: {}, rpc: {} };
    const result = await recording(rec, async () => {
      const r = await runVerify(row.id, now);
      await runHistory(row.id);
      return r;
    });
    recordedById.set(row.id, rec);
    live.push({ number: row.data.licenceNumber, id: row.id, issuer: row.issuer, version: row.version, verdict: result.verdict, reason: result.reason });
    const s = await scenario({
      name: `live ${row.data.licenceNumber}`, note: `Recorded from the running stack (${row.issuer}, version ${row.version}, status ${row.data.status}).`,
      origin: "recorded", tarId: row.id, now: nowIso, presented: null, recording: rec,
    }, { history: true });
    if (s.expected.verdict !== result.verdict || s.expected.reason !== result.reason) throw new Error(`replay of ${row.id} differs from the live run`);
    scenarios.push(s);
  }
  write("live-expected.json", { recordedAt: nowIso, licences: live });

  const find = (number: string) => {
    const row = list.licences.find((l) => l.data.licenceNumber === number);
    if (!row) throw new Error(`${number} is not in the register`);
    return { row, rec: recordedById.get(row.id) as Recording };
  };
  const cfgRec = recordedById.values().next().value as Recording;
  const config = bodyOf(cfgRec, "GET /api/config") as { issuers: { id: string; wallet: string; profileId: string; rootId: string }[] };
  const oik = config.issuers.find((i) => i.id === "oik")!;
  const omk = config.issuers.find((i) => i.id === "omk")!;

  // --- More real recordings: id spellings and an address without a contract.
  {
    const { row } = find("OIK-100001");
    const { contract } = parseTarId(row.id);
    for (const [label, id] of [
      ["0x spelling", `urn:tar:eip155.31337:${contract}`],
      ["upper-case address", `urn:tar:eip155.31337:${contract.slice(2).toUpperCase()}`],
    ] as const) {
      const rec: Recording = { http: {}, rpc: {} };
      await recording(rec, () => runVerify(id, now));
      scenarios.push(await scenario({ name: `live OIK-100001, ${label}`, note: "Recorded: the same licence under another spelling of its id.", origin: "recorded", tarId: id, now: nowIso, presented: null, recording: rec }));
    }
    const missing = "urn:tar:eip155.31337:00000000000000000000000000000000000000aa";
    const rec: Recording = { http: {}, rpc: {} };
    await recording(rec, () => runVerify(missing, now));
    scenarios.push(await scenario({ name: "no contract at the address", note: "Recorded: an id whose address has no code.", origin: "recorded", tarId: missing, now: nowIso, presented: null, recording: rec }));
    for (const [label, id] of [["invalid id", "urn:tar:eip155.31337:xyz"], ["id of another chain", `urn:tar:eip155.1:${contract.slice(2)}`]] as const) {
      const r: Recording = { http: {}, rpc: {} };
      await recording(r, () => runVerify(id, now));
      scenarios.push(await scenario({ name: label, note: "Recorded.", origin: "recorded", tarId: id, now: nowIso, presented: null, recording: r }));
    }
  }

  // --- Synthetic scenarios, each derived from a recording.
  const derive = (number: string) => {
    const { row, rec } = find(number);
    return { row, rec: clone(rec), contract: parseTarId(row.id).contract };
  };
  const setPayload = (rec: Recording, id: string, contract: string, data: unknown, patchChain: boolean) => {
    const dto = bodyOf(rec, tarKey(id)) as { version: number; data: unknown; checksum: string };
    dto.data = data;
    rec.http[tarKey(id)] = ok(dto);
    if (patchChain) rec.rpc[checksumCall(contract, dto.version)] = rpcOk(digestPayload(data).checksum);
  };
  const synth = (name: string, note: string, tarId: string, rec: Recording, extra: Partial<Scenario> = {}) =>
    ({ name, note, origin: "synthetic" as const, tarId, now: nowIso, presented: null, recording: rec, ...extra });

  {
    const { row, rec, contract } = derive("OIK-100001");
    const data = { ...(bodyOf(rec, tarKey(row.id)) as { data: Record<string, unknown> }).data, holderName: "Arbër Collaku" };
    setPayload(rec, row.id, contract, data, false);
    scenarios.push(await scenario(synth("tampered payload", "The app serves an altered name; the contract keeps the original checksum.", row.id, rec)));
  }
  {
    const { row, rec } = derive("OIK-100003");
    const dto = bodyOf(rec, tarKey(row.id)) as { version: number; checksum: string };
    dto.checksum = "0x" + "AB".repeat(32);
    rec.http[tarKey(row.id)] = ok(dto);
    scenarios.push(await scenario(synth("registry claim differs", "The Registry's own checksum claim is wrong; the verdict ignores it.", row.id, rec)));
  }
  {
    const { row, rec } = derive("OIK-100003");
    const dto = bodyOf(rec, tarKey(row.id)) as { version: number };
    dto.version = 1;
    rec.http[tarKey(row.id)] = ok(dto);
    scenarios.push(await scenario(synth("registry behind", "The app serves version 1 of a two-version record as the latest.", row.id, rec)));
  }
  {
    const { row, rec, contract } = derive("OIK-100001");
    rec.rpc[callKey(contract, SEL.owner)] = rpcOk(`0x${word("000000000000000000000000000000000000dead")}`);
    scenarios.push(await scenario(synth("owner is not the chamber", "owner() names another address, although the address derives from the nurses' wallet.", row.id, rec)));
  }
  {
    const { row, rec } = derive("OIK-100001");
    rec.rpc[countKey(oik.wallet)] = rpcOk("0x0");
    rec.rpc[countKey(omk.wallet)] = rpcOk("0x0");
    scenarios.push(await scenario(synth("not deployed by any chamber", "Neither wallet has sent a transaction, so no chamber deployed the contract.", row.id, rec)));
  }
  {
    // A doctors' contract holding a nursing licence under the nurses' profile.
    const { row, rec, contract } = derive("OMK-100001");
    const nurse = (bodyOf(find("OIK-100001").rec, tarKey(find("OIK-100001").row.id)) as { data: Record<string, unknown> }).data;
    setPayload(rec, row.id, contract, nurse, true);
    scenarios.push(await scenario(synth("wrong chamber's profile", "Anchored by the doctors' wallet, but under the nurses' profile.", row.id, rec)));
  }
  {
    // The doctors' own profile, but a nursing licence's type and number.
    const { row, rec, contract } = derive("OMK-100001");
    const nurse = (bodyOf(find("OIK-100001").rec, tarKey(find("OIK-100001").row.id)) as { data: Record<string, unknown> }).data;
    setPayload(rec, row.id, contract, { ...nurse, "@context": omk.profileId }, true);
    scenarios.push(await scenario(synth("wrong chamber's type", "Doctors' wallet and profile, but a NursingLicence.", row.id, rec)));
  }
  {
    const { row, rec, contract } = derive("OIK-100002");
    const data = { ...(bodyOf(rec, tarKey(row.id)) as { data: Record<string, unknown> }).data, personalNumber: "1234567890" };
    setPayload(rec, row.id, contract, data, true);
    scenarios.push(await scenario(synth("not a licence", "Authentic and anchored, but with a field a licence may not have.", row.id, rec)));
  }
  {
    const { row, rec, contract } = derive("OIK-100002");
    setPayload(rec, row.id, contract, ["not", "an", "object"], true);
    scenarios.push(await scenario(synth("payload is an array", "Authentic and anchored, but the payload is not an object.", row.id, rec)));
  }
  {
    const { row, rec } = derive("OIK-100002");
    const key = tarKey(oik.profileId);
    const dto = bodyOf(rec, key) as { data: Record<string, unknown> };
    dto.data = { ...dto.data, "schema:title": "Altered profile" };
    rec.http[key] = ok(dto);
    scenarios.push(await scenario(synth("profile tampered", "The profile served does not match its contract.", row.id, rec)));
  }
  {
    const { row, rec } = derive("OIK-100002");
    rec.http[tarKey(oik.profileId)] = ok({ error: "registry_unreachable" }, 503);
    scenarios.push(await scenario(synth("profile unreadable", "The profile cannot be read.", row.id, rec)));
  }
  {
    const { row, rec } = derive("OMK-100002");
    rec.rpc = {};
    rec.rpcFallback = ok({ error: "chain_unreachable" }, 503);
    scenarios.push(await scenario(synth("chain down", "The relay cannot reach the chain: every RPC call answers 503.", row.id, rec), { history: true }));
  }
  {
    const { row, rec } = derive("OMK-100002");
    rec.rpc = {};
    rec.rpcFallback = { network: true };
    scenarios.push(await scenario(synth("rpc unreachable", "The RPC endpoint does not answer at all.", row.id, rec)));
  }
  {
    const { row, rec } = derive("OMK-100002");
    rec.rpc[`eth_chainId []`] = rpcOk("0x1");
    scenarios.push(await scenario(synth("node on another chain", "The RPC endpoint answers for chain 1.", row.id, rec)));
  }
  {
    const { row, rec } = derive("OMK-100002");
    for (const k of Object.keys(rec.http)) if (k.startsWith("GET /api/tar/")) delete rec.http[k];
    rec.httpFallback = ok({ error: "registry_unreachable" }, 503);
    scenarios.push(await scenario(synth("registries down", "Every public TAR read answers 503.", row.id, rec)));
  }
  {
    const { row, rec } = derive("OMK-100002");
    rec.http[tarKey(row.id)] = { network: true };
    scenarios.push(await scenario(synth("payload unreachable", "The latest version cannot be fetched (network failure).", row.id, rec)));
  }
  {
    const { row, rec } = derive("OMK-100002");
    rec.http[tarKey(row.id)] = ok({ error: "not_found" }, 404);
    scenarios.push(await scenario(synth("payload not served", "The app says it has no such record although the contract exists.", row.id, rec)));
  }
  {
    const { row, rec } = derive("OIK-100003");
    const dto = bodyOf(rec, tarKey(row.id)) as { version: number };
    dto.version = 3;
    rec.http[tarKey(row.id)] = ok(dto);
    rec.rpc[checksumCall(parseTarId(row.id).contract, 3)] = ok({ jsonrpc: "2.0", id: 1, error: { code: 3, message: "execution reverted", data: "0x" } });
    scenarios.push(await scenario(synth("registry ahead of the chain", "The app serves a version 3 the contract does not hold.", row.id, rec)));
  }
  {
    const { row, rec } = derive("OIK-100003");
    const dto = bodyOf(rec, tarKey(row.id)) as Record<string, unknown>;
    delete dto.version;
    rec.http[tarKey(row.id)] = ok(dto);
    scenarios.push(await scenario(synth("version missing", "The latest version's DTO has no version number.", row.id, rec)));
  }
  {
    const { row, rec } = derive("OIK-100003");
    rec.http[tarKey(row.id)] = ok("this is not json");
    scenarios.push(await scenario(synth("payload not json", "The app answers 200 with a body that is not JSON.", row.id, rec)));
  }
  {
    const { row, rec } = derive("OIK-100003");
    rec.http[`${tarKey(row.id)}/withdrawal`] = ok({ error: "registry_unreachable" }, 503);
    scenarios.push(await scenario(synth("withdrawal source down", "The withdrawal notice cannot be asked for.", row.id, rec)));
  }

  // Withdrawal: a notice deployed by the chamber's wallet as its next contract.
  const withdrawn = async (name: string, note: string, signer: typeof oik, serveRecord: "410" | "tombstone" | "record") => {
    const { row, rec } = derive("OIK-100002");
    const countEx = rec.rpc[countKey(signer.wallet)];
    const count = countEx && !("network" in countEx)
      ? Number((JSON.parse(countEx.body) as { result: string }).result)
      : Number((JSON.parse((cfgRec.rpc[countKey(signer.wallet)] as { body: string }).body) as { result: string }).result);
    const noticeAddr = getContractAddress({ from: signer.wallet as ViemAddress, nonce: BigInt(count) }).toLowerCase();
    const noticeId = `urn:tar:eip155.31337:${noticeAddr.slice(2)}`;
    const notice = { "@context": signer.rootId, "@type": "LicenceWithdrawal", licence: row.id, date: "2026-11-25T12:00:00Z", category: "court_order" };
    const code = rec.rpc[codeKey(parseTarId(row.id).contract)];
    rec.rpc[countKey(signer.wallet)] = rpcOk(`0x${(count + 1).toString(16)}`);
    rec.rpc[codeKey(noticeAddr)] = code;
    rec.rpc[callKey(noticeAddr, SEL.owner)] = rpcOk(`0x${word(signer.wallet.slice(2))}`);
    rec.rpc[callKey(noticeAddr, SEL.totalVersions)] = rpcOk(`0x${word("1")}`);
    rec.rpc[checksumCall(noticeAddr, 1)] = rpcOk(digestPayload(notice).checksum);
    const d = digestPayload(notice);
    rec.http[`${tarKey(row.id)}/withdrawal`] = ok({ notice: { id: noticeId, version: 1, data: notice, checksum: d.checksum.toUpperCase().replace("0X", "0x") } });
    const gone = ok({ error: "withdrawn", withdrawn: { notice: noticeId, date: notice.date, category: notice.category } }, 410);
    if (serveRecord === "410") {
      rec.http[tarKey(row.id)] = gone;
      for (const k of Object.keys(rec.http)) if (k.startsWith(`${tarKey(row.id)}/versions/`)) rec.http[k] = gone;
    } else if (serveRecord === "tombstone") {
      const dto = bodyOf(rec, tarKey(row.id)) as { data: unknown };
      dto.data = { withdrawn: noticeId };
      rec.http[tarKey(row.id)] = ok(dto);
    }
    scenarios.push(await scenario(synth(name, note, row.id, rec), { history: true }));
  };
  await withdrawn("withdrawn", "A verified notice of the nurses' chamber names this licence; the app answers 410.", oik, "410");
  await withdrawn("withdrawn and erased", "A verified notice, and the stored copy is a tombstone.", oik, "tombstone");
  await withdrawn("notice of the other chamber", "The notice was deployed by the doctors' wallet: ignored; the app's 410 is only a claim.", omk, "410");
  await withdrawn("notice of the other chamber, record served", "Forged notice ignored; the record itself verifies.", omk, "record");

  // Presented credential files.
  {
    const { row, rec } = derive("OIK-100003");
    const v1 = bodyOf(rec, `${tarKey(row.id)}/versions/1`) as { data: unknown };
    const v2 = bodyOf(rec, `${tarKey(row.id)}/versions/2`) as { data: unknown };
    scenarios.push(await scenario(synth("presented old version", "A file of version 1 of a renewed licence.", row.id, clone(rec), { presented: { version: 1, data: v1.data } })));
    scenarios.push(await scenario(synth("presented latest version", "A file of the current version: no Registry read needed.", row.id, clone(rec), { presented: { version: 2, data: v2.data } })));
    scenarios.push(await scenario(synth("presented altered file", "A file whose content was altered.", row.id, clone(rec), { presented: { version: 2, data: { ...(v2.data as object), validUntil: "2040-01-01" } } })));
    scenarios.push(await scenario(synth("presented unknown version", "A file naming a version the contract does not have.", row.id, clone(rec), { presented: { version: 9, data: v2.data } })));
    const down = clone(rec);
    down.http[tarKey(row.id)] = { network: true };
    scenarios.push(await scenario(synth("presented old version, registry down", "An old file, and the current version cannot be read.", row.id, down, { presented: { version: 1, data: v1.data } })));
  }

  // Dates: Kosovo midnight.
  {
    const { row, rec } = derive("OIK-100008"); // validUntil 2025-09-30
    scenarios.push(await scenario(synth("last valid minute (Belgrade)", "2025-09-30 23:59:59 in Belgrade (CEST).", row.id, clone(rec), { now: "2025-09-30T21:59:59.000Z" })));
    scenarios.push(await scenario(synth("first expired minute (Belgrade)", "2025-10-01 00:00 in Belgrade, still 30 September in UTC.", row.id, clone(rec), { now: "2025-09-30T22:00:00.000Z" })));
  }
  {
    const { row, rec } = derive("OIK-100004"); // validFrom 2026-02-02
    scenarios.push(await scenario(synth("not yet valid (Belgrade)", "2026-02-01 23:59:59 in Belgrade (CET).", row.id, clone(rec), { now: "2026-02-01T22:59:59.000Z" })));
    scenarios.push(await scenario(synth("first valid minute (Belgrade)", "2026-02-02 00:00 in Belgrade, still 1 February in UTC.", row.id, clone(rec), { now: "2026-02-01T23:00:00.000Z" })));
  }

  write("scenarios.json", { recordedAt: nowIso, baseURL: BASE, rpcURL: `${BASE}/api/rpc`, scenarios });

  // Licence number lookups (the public register).
  const lookups: { input: string; recording: Recording; expected: { id: string | null } | { error: string } }[] = [];
  for (const input of ["OIK-100001", "omk-100003", "  oik-100006 ", "OIK-999999", "XYZ-1", "OMK-100005"]) {
    const rec: Recording = { http: {}, rpc: {} };
    let expected: { id: string | null } | { error: string };
    try {
      expected = { id: await recording(rec, () => lookupLicenceNumber(input)) };
    } catch (err) {
      expected = { error: (err as { code?: string }).code ?? "unexpected" };
    }
    lookups.push({ input, recording: rec, expected });
  }
  write("lookups.json", lookups);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
