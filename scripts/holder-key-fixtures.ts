/**
 * Cross-language test vectors for the holder letter (ECDSA P-256 keys, presentations, key records).
 *
 *   npx tsx scripts/holder-key-fixtures.ts
 *
 * Pure: no network, no Registry, no chain. Writes two NEW fixture files next to the iOS fixtures
 * (the existing ones from scripts/ios-fixtures.ts are not touched):
 *
 *   holder-key-vectors.json    a TEST key pair (labelled as such; it protects nothing), a letter
 *                              link, presentation links with the outcome each must get, base64url
 *                              cases. Signatures made with node:crypto.
 *   holder-key-scenarios.json  `checkHolderKey` scenarios on a mocked chain and Registry answer,
 *                              each with the result the TypeScript code gives.
 *
 * The Swift tests (HolderKeyTests) check the Swift port against both; tests/unit/holder-key.test.ts
 * checks the TypeScript side against them too. ECDSA signatures are randomised, so running this
 * again changes the files: commit the new ones together.
 */
import { generateKeyPairSync, sign } from "node:crypto";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { getContractAddress } from "viem";
import {
  HOLDER_KEY_ALGORITHM, HOLDER_KEY_TYPE, checkHolderKey, fromBase64Url, handoverMessage, letterExpired, letterLink, parsePresentation, presentationLink, presentationMessage,
  toBase64Url, verifyPresentation, type FetchedHolderKey, type HolderKeyCheck,
} from "../src/lib/licence/holder-key";
import { digestPayload, type Hex } from "../src/lib/registry/canonical";
import { ChainError, type ChainReader } from "../src/lib/registry/chain";
import type { Address } from "../src/lib/registry/tar-id";

const OUT = path.resolve(__dirname, "../ios/LicencaKit/Tests/LicencaKitTests/Fixtures");
const CHAIN_ID = 31337;
const BASE = "http://localhost:3000";
const NURSES = "0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266" as Address;
const DOCTORS = "0x70997970c51812dc3a010c7d01b50e0d17dc79c8" as Address;
const OTHER = "0x90f79bf6eb2c4f870365e785982e1f101e93b906" as Address;
const TRANSACTIONS = 40;

const deployed = (wallet: Address, nonce: number) => getContractAddress({ from: wallet, nonce: BigInt(nonce) }).toLowerCase() as Address;
const idOf = (address: string, withPrefix = false) => `urn:tar:eip155.${CHAIN_ID}:${withPrefix ? address : address.slice(2)}`;

// --- Keys ---------------------------------------------------------------------------------------

function keyPair() {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = privateKey.export({ format: "jwk" });
  const raw = publicKey.export({ format: "der", type: "spki" }).subarray(-65);
  return { privateKey, d: jwk.d as string, publicKey: toBase64Url(new Uint8Array(raw)) };
}

function signText(key: ReturnType<typeof keyPair>, message: string): string {
  return toBase64Url(new Uint8Array(sign("sha256", Buffer.from(message, "utf8"), { key: key.privateKey, dsaEncoding: "ieee-p1363" })));
}

async function vectors() {
  const holder = keyPair();
  const stranger = keyPair();
  const licenceId = idOf(deployed(NURSES, 2));
  const otherSpelling = idOf(deployed(NURSES, 2), true);
  const now = 1_795_000_000; // 2026-11-18T08:26:40Z
  const registered: HolderKeyCheck = {
    status: "registered",
    evidence: { recordId: idOf(deployed(NURSES, 3)), contract: deployed(NURSES, 3), publicKey: holder.publicKey, stage: "phone", date: "2026-11-18", proof: null as never, deployedAtNonce: 3 },
  };
  const link = (t: number, s: string) => presentationLink(BASE, licenceId, { t, s });
  const sig = (t: number, id = licenceId, key = holder) => signText(key, presentationMessage(id, t));
  const cases: { name: string; link: string; key?: "registered" | "letter" | "cancelled" | "none" }[] = [
    { name: "made 12 seconds ago", link: link(now - 12, sig(now - 12)) },
    { name: "made just now", link: link(now, sig(now)) },
    { name: "phone clock 30 seconds ahead", link: link(now + 30, sig(now + 30)) },
    { name: "exactly 90 seconds old", link: link(now - 90, sig(now - 90)) },
    { name: "91 seconds old", link: link(now - 91, sig(now - 91)) },
    { name: "an hour old", link: link(now - 3600, sig(now - 3600)) },
    { name: "91 seconds in the future", link: link(now + 91, sig(now + 91)) },
    { name: "time changed after signing", link: link(now - 5, sig(now - 6)) },
    { name: "signed by another key", link: link(now - 5, sig(now - 5, licenceId, stranger)) },
    { name: "signed for the 0x spelling of the id", link: link(now - 5, sig(now - 5, otherSpelling)) },
    { name: "signature one byte short", link: link(now - 5, sig(now - 5).slice(0, 85)) },
    { name: "time with a leading zero", link: `${BASE}/v/${licenceId}?t=0${now - 5}&s=${sig(now - 5)}` },
    { name: "time without a signature", link: `${BASE}/v/${licenceId}?t=${now - 5}` },
    { name: "no presentation", link: `${BASE}/v/${licenceId}` },
    { name: "genuine, but the licence has no key", link: link(now - 5, sig(now - 5)), key: "none" },
    { name: "genuine, but the key was cancelled", link: link(now - 5, sig(now - 5)), key: "cancelled" },
    { name: "signed by the letter's key, not yet handed over", link: link(now - 5, sig(now - 5)), key: "letter" },
  ];
  const presentations = [];
  for (const c of cases) {
    const key: HolderKeyCheck = c.key === "none" ? { status: "none" }
      : c.key === "cancelled" ? { status: "cancelled", evidence: { ...registered.evidence, publicKey: null, stage: "cancelled" } }
      : c.key === "letter" ? { status: "registered", evidence: { ...registered.evidence, stage: "letter" } } : registered;
    const expected = await verifyPresentation(licenceId, parsePresentation(new URL(c.link).search), key, new Date(now * 1000));
    presentations.push({ name: c.name, link: c.link, key: c.key ?? "registered", expected });
  }

  // The handover: the letter's key signs the phone's new public key for the record's current version.
  const phone = keyPair();
  const handover = {
    letterPrivateKey: holder.d,
    letterPublicKey: holder.publicKey,
    version: 1,
    newPublicKey: phone.publicKey,
    message: handoverMessage(licenceId, 1, phone.publicKey),
    signature: signText(holder, handoverMessage(licenceId, 1, phone.publicKey)),
    /** Signed for version 1 but checked for version 2: a replay. Must not verify. */
    replayMessage: handoverMessage(licenceId, 2, phone.publicKey),
  };
  const day = (iso: string) => new Date(`${iso}T12:00:00+01:00`);
  const expiry = [
    ["2026-11-18", "2026-11-18"], ["2026-11-18", "2026-12-18"], ["2026-11-18", "2026-12-19"], ["2026-11-18", "2026-11-17"],
    ["2026-02-27", "2026-03-29"], ["2026-02-27", "2026-03-30"],
  ].map(([date, today]) => ({ date, now: day(today).toISOString(), expired: letterExpired(date, day(today)) }));

  const bytes = [[], [0], [0, 1], [0, 1, 2], [255, 254, 253, 252], Array.from({ length: 65 }, (_, i) => (i * 37 + 4) & 255)];
  return {
    note: "TEST VECTORS ONLY. This key pair was generated for these tests and protects nothing.",
    base: BASE,
    licenceId,
    now,
    holder: { privateKey: holder.d, publicKey: holder.publicKey },
    stranger: { publicKey: stranger.publicKey },
    letterLink: letterLink(BASE, licenceId, holder.d),
    letterLinks: {
      valid: [letterLink(BASE, licenceId, holder.d), letterLink(`${BASE}/`, otherSpelling, holder.d), `https://licenca.example/letter/${encodeURIComponent(licenceId)}#k=${holder.d}`],
      invalid: [
        `${BASE}/letter/${licenceId}`,
        `${BASE}/letter/${licenceId}#k=${holder.d.slice(1)}`,
        `${BASE}/letter/${licenceId}#k=${holder.d}=`,
        `${BASE}/letter/${licenceId}?k=${holder.d}`,
        `${BASE}/v/${licenceId}#k=${holder.d}`,
        `${BASE}/letter/urn:tar:eip155.31337:xyz#k=${holder.d}`,
        `ftp://localhost/letter/${licenceId}#k=${holder.d}`,
        holder.d,
      ],
    },
    signature: { message: presentationMessage(licenceId, now), signature: sig(now) },
    handover,
    letterExpiry: expiry,
    presentations,
    base64url: {
      valid: bytes.map((b) => ({ hex: Buffer.from(b).toString("hex"), text: toBase64Url(new Uint8Array(b)) })),
      invalid: ["A", "AB=", "AB+/", "AB C", "AB==", "AR", "AAB", "AAAAA"].filter((t) => fromBase64Url(t) === null),
    },
  };
}

// --- Key record scenarios -----------------------------------------------------------------------

interface Contract { owner: string; checksums: Hex[] }
interface Scenario {
  name: string;
  licenceId: string;
  issuer: { id: "oik" | "omk"; wallet: Address; rootId: string };
  transactions: Record<string, number>;
  contracts: Record<string, Contract>;
  /** What the key source answers: a record, null, or "down". */
  source: FetchedHolderKey | null | "down";
  chainDown?: boolean;
  expected?: unknown;
}

class MockChain implements ChainReader {
  readonly rpcUrl = "mock://chain";
  constructor(private s: Scenario) {}
  async chainId() { return CHAIN_ID; }
  async transactionCount(account: Address) {
    if (this.s.chainDown) throw new ChainError("rpc_unreachable", "down");
    return this.s.transactions[account.toLowerCase()] ?? 0;
  }
  async state(contract: Address) {
    if (this.s.chainDown) throw new ChainError("rpc_unreachable", "down");
    const c = this.s.contracts[contract.toLowerCase()];
    if (!c) throw new ChainError("no_contract", "none");
    return { totalVersions: c.checksums.length, owner: c.owner.toLowerCase() as Address };
  }
  async checksum(contract: Address, version: number) {
    if (this.s.chainDown) throw new ChainError("rpc_unreachable", "down");
    const c = this.s.contracts[contract.toLowerCase()];
    if (!c) throw new ChainError("no_contract", "none");
    if (!Number.isInteger(version) || version < 1 || version > c.checksums.length) throw new ChainError("no_such_version", "none");
    return c.checksums[version - 1];
  }
}

function scenarios(publicKey: string, replacement: string): Scenario[] {
  const root = idOf(deployed(NURSES, 0));
  const licence = idOf(deployed(NURSES, 2));
  const otherLicence = idOf(deployed(NURSES, 5));
  const recordAddress = deployed(NURSES, 7);
  const record = idOf(recordAddress);
  const payload = (over: Record<string, unknown> = {}) => ({
    "@context": root, "@type": HOLDER_KEY_TYPE, licence, algorithm: HOLDER_KEY_ALGORITHM, publicKey, stage: "letter", date: "2026-11-18", ...over,
  });
  const sum = (p: unknown) => digestPayload(p).checksum;
  const fetched = (id: string, version: number, data: unknown): FetchedHolderKey => ({ id, version, data, checksum: sum(data).toUpperCase() });
  const issuer = { id: "oik" as const, wallet: NURSES, rootId: root };
  const base = (name: string, contracts: Record<string, Contract>, source: Scenario["source"], over: Partial<Scenario> = {}): Scenario => ({
    name, licenceId: licence, issuer, transactions: { [NURSES]: TRANSACTIONS, [DOCTORS]: TRANSACTIONS, [OTHER]: TRANSACTIONS },
    contracts: { [recordAddress]: { owner: NURSES, checksums: [sum(payload())] }, ...contracts }, source, ...over,
  });
  const v1 = payload();
  const v2 = payload({ publicKey: replacement, stage: "phone", date: "2026-11-20" });
  const cancelled = payload({ publicKey: null, stage: "cancelled", date: "2026-11-21" });
  const foreignAddress = deployed(OTHER, 1);
  const doctorsAddress = deployed(DOCTORS, 7);
  const lookalike = "0x" + "5a".repeat(20);
  return [
    base("genuine", {}, fetched(record, 1, v1)),
    base("genuine, the id spelt with 0x", {}, fetched(idOf(recordAddress, true), 1, v1)),
    base("a cancelled stage with a key", { [recordAddress]: { owner: NURSES, checksums: [sum(payload({ stage: "cancelled" }))] } }, fetched(record, 1, payload({ stage: "cancelled" }))),
    base("handed over: version 2 is the phone's", { [recordAddress]: { owner: NURSES, checksums: [sum(v1), sum(v2)] } }, fetched(record, 2, v2)),
    base("older version presented as current", { [recordAddress]: { owner: NURSES, checksums: [sum(v1), sum(v2)] } }, fetched(record, 1, v1)),
    base("cancelled key", { [recordAddress]: { owner: NURSES, checksums: [sum(v1), sum(cancelled)] } }, fetched(record, 2, cancelled)),
    base("deployed by another wallet", { [foreignAddress]: { owner: OTHER, checksums: [sum(v1)] } }, fetched(idOf(foreignAddress), 1, v1)),
    base("owner() names the chamber, but its wallet did not deploy it", { [lookalike]: { owner: NURSES, checksums: [sum(v1)] } }, fetched(idOf(lookalike), 1, v1)),
    base("deployed by the chamber, but owner() names another", { [recordAddress]: { owner: OTHER, checksums: [sum(v1)] } }, fetched(record, 1, v1)),
    base("deployed by the other chamber's wallet", { [doctorsAddress]: { owner: DOCTORS, checksums: [sum(v1)] } }, fetched(idOf(doctorsAddress), 1, v1)),
    base("names another licence", { [recordAddress]: { owner: NURSES, checksums: [sum(payload({ licence: otherLicence }))] } }, fetched(record, 1, payload({ licence: otherLicence }))),
    base("tampered content", {}, fetched(record, 1, payload({ publicKey: replacement }))),
    base("a field too many", { [recordAddress]: { owner: NURSES, checksums: [sum(payload({ holderName: "Arta Krasniqi" }))] } }, fetched(record, 1, payload({ holderName: "Arta Krasniqi" }))),
    base("@context is not the chamber's root schema", { [recordAddress]: { owner: NURSES, checksums: [sum(payload({ "@context": idOf(deployed(NURSES, 1)) }))] } }, fetched(record, 1, payload({ "@context": idOf(deployed(NURSES, 1)) }))),
    base("not a point-shaped key", { [recordAddress]: { owner: NURSES, checksums: [sum(payload({ publicKey: "C" + publicKey.slice(1) }))] } }, fetched(record, 1, payload({ publicKey: "C" + publicKey.slice(1) }))),
    base("the record is the licence itself", {}, fetched(licence, 1, v1)),
    base("no contract at the record's address", {}, fetched(idOf(deployed(NURSES, 9)), 1, v1)),
    base("no record", {}, null),
    base("Registry down", {}, "down"),
    base("chain down", {}, fetched(record, 1, v1), { chainDown: true }),
  ];
}

async function evaluate(s: Scenario) {
  const chain = new MockChain(s);
  const check = await checkHolderKey(
    { tarId: s.licenceId, licence: {} as never, trust: { issuer: s.issuer.id } as never },
    {
      chain, chainId: CHAIN_ID, trust: [{ id: s.issuer.id, wallet: s.issuer.wallet, profileId: null, rootId: s.issuer.rootId }],
      fetchHolderKey: async () => {
        if (s.source === "down") throw new Error("down");
        return s.source;
      },
    },
  );
  if (check.status === "registered" || check.status === "cancelled") {
    const e = check.evidence;
    return { status: check.status, recordId: e.recordId, contract: e.contract, publicKey: e.publicKey, stage: e.stage, date: e.date, deployedAtNonce: e.deployedAtNonce, version: e.proof.version, computed: e.proof.computed };
  }
  return { status: check.status };
}

async function main() {
  const v = await vectors();
  const replacement = keyPair().publicKey;
  const list = scenarios(v.holder.publicKey, replacement);
  for (const s of list) s.expected = await evaluate(s);
  writeFileSync(path.join(OUT, "holder-key-vectors.json"), `${JSON.stringify(v, null, 2)}\n`);
  writeFileSync(path.join(OUT, "holder-key-scenarios.json"), `${JSON.stringify({ chainId: CHAIN_ID, scenarios: list }, null, 2)}\n`);
  console.log(`wrote ${v.presentations.length} presentation cases and ${list.length} key record scenarios`);
  for (const s of list) console.log(`  ${s.name}: ${(s.expected as { status: string }).status}`);
}

void main();
