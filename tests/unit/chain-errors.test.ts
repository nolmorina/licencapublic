/**
 * Passing RPC failures are never read as definitive answers. The real `createChainReader` (viem)
 * against a scripted JSON-RPC node on a random loopback port: HTTP 429 and 403, JSON-RPC -32005
 * "limit exceeded", -32000 "header not found", -32603 on eth_call, an empty "0x" result, and a real
 * revert. Only the revert is `no_such_version`; only eth_getCode = "0x" is `no_contract`. Then the
 * verdicts: a licence, its withdrawal notice and its holder key all end "cannot say" (unverifiable /
 * thrown / unavailable) under such failures, never `not_found`, `untrusted`, or an ignored record.
 * Nothing here touches the project's chain.
 */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { checkHolderKey, verifyHolderKey, type FetchedHolderKey } from "@/lib/licence/holder-key";
import { verifyLicence, verifyWithdrawalNotice } from "@/lib/licence/verify";
import { buildWithdrawalPayload } from "@/lib/licence/withdrawal";
import { ChainError, createChainReader, type ChainFailure } from "@/lib/registry/chain";
import { parseTarId, type Address } from "@/lib/registry/tar-id";
import {
  CHAIN_ID, LICENCE_ID, PROFILE_ID, ROOT_ID, TRUST, deployedByIssuer, licencePayload, makeWorld,
} from "../helpers/fakes";

interface RpcRequest { id: number; method: string; params: unknown[] }
type Answer = { result: unknown } | { error: { code: number; message: string; data?: string } } | { http: number; body: string; json?: boolean };
type Handler = (req: RpcRequest) => Answer;
interface Ledger { contracts: Map<string, { owner: string; checksums: string[] }>; transactions: Map<string, number> }

const SEL = { getChecksum: "0x4c9c2757", totalVersions: "0x0644f83a", owner: "0x8da5cb5b" };
const word = (hex: string) => `0x${hex.replace(/^0x/, "").padStart(64, "0")}`;
/** abi.encode(Error("TAR: version does not exist")), as anvil returns it with the revert. */
const REVERT_DATA = `0x08c379a0${word("20").slice(2)}${word("1c").slice(2)}${Buffer.from("TAR: version does not exist").toString("hex").padEnd(64, "0")}`;

/** A node serving `ledger`. */
function honest(ledger: Ledger): Handler {
  return (req) => {
    if (req.method === "eth_chainId") return { result: `0x${CHAIN_ID.toString(16)}` };
    if (req.method === "eth_getCode") return { result: ledger.contracts.has(String(req.params[0]).toLowerCase()) ? "0x6080" : "0x" };
    if (req.method === "eth_getTransactionCount") return { result: `0x${(ledger.transactions.get(String(req.params[0]).toLowerCase()) ?? 0).toString(16)}` };
    if (req.method === "eth_call") {
      const { to, data } = req.params[0] as { to: string; data: string };
      const c = ledger.contracts.get(to.toLowerCase());
      if (!c) return { result: "0x" };
      if (data.startsWith(SEL.totalVersions)) return { result: word(c.checksums.length.toString(16)) };
      if (data.startsWith(SEL.owner)) return { result: word(c.owner) };
      if (data.startsWith(SEL.getChecksum)) {
        const index = Number(BigInt(`0x${data.slice(10)}`));
        if (index >= c.checksums.length) return { error: { code: 3, message: "execution reverted: TAR: version does not exist", data: REVERT_DATA } };
        return { result: c.checksums[index] };
      }
    }
    return { error: { code: -32601, message: "Method not found" } };
  };
}

/** The transient or odd answers a real node or provider gives. */
const TRANSIENT: Record<string, Answer> = {
  "HTTP 429": { http: 429, body: "Too Many Requests" },
  "HTTP 429 with a JSON-RPC body": { http: 429, body: JSON.stringify({ jsonrpc: "2.0", id: 0, error: { code: 429, message: "Too many requests" } }), json: true },
  "HTTP 403": { http: 403, body: "Forbidden" },
  "-32005 limit exceeded": { error: { code: -32005, message: "limit exceeded" } },
  "-32000 header not found": { error: { code: -32000, message: "header not found" } },
  "-32603 internal error": { error: { code: -32603, message: "Internal error" } },
  "an empty 0x result": { result: "0x" },
};
const EXPECTED: Record<string, ChainFailure> = {
  "HTTP 429": "rpc_unreachable",
  "HTTP 429 with a JSON-RPC body": "rpc_unreachable",
  "HTTP 403": "rpc_unreachable",
  "-32005 limit exceeded": "rpc_unreachable",
  "-32000 header not found": "unexpected",
  "-32603 internal error": "unexpected",
  "an empty 0x result": "unexpected",
};

/** `base`, except that getChecksum on `contract` (any contract when omitted) gets `fault`. */
function faultyChecksum(base: Handler, fault: Answer, contract?: string): Handler {
  return (req) => {
    const first = (req.params[0] ?? {}) as { to?: string; data?: string };
    const hit = req.method === "eth_call" && String(first.data).startsWith(SEL.getChecksum) && (!contract || first.to?.toLowerCase() === contract);
    return hit ? fault : base(req);
  };
}

let server: Server;
let url = "";
let handler: Handler = () => ({ http: 500, body: "unset" });

beforeAll(async () => {
  server = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => { raw += chunk; });
    req.on("end", () => {
      const parsed = JSON.parse(raw) as RpcRequest;
      const answer = handler({ id: parsed.id, method: parsed.method, params: parsed.params ?? [] });
      if ("http" in answer) {
        const body = answer.json ? JSON.stringify({ ...JSON.parse(answer.body), id: parsed.id }) : answer.body;
        res.writeHead(answer.http, { "Content-Type": answer.json ? "application/json" : "text/plain" }).end(body);
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: parsed.id, ...answer }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => { await new Promise((resolve) => server.close(resolve)); });

const failureOf = async (p: Promise<unknown>): Promise<ChainFailure> => {
  try {
    await p;
  } catch (err) {
    expect(err).toBeInstanceOf(ChainError);
    return (err as ChainError).failure;
  }
  throw new Error("expected a ChainError");
};

const CONTRACT = parseTarId(LICENCE_ID).contract;
const PROFILE_CONTRACT = parseTarId(PROFILE_ID).contract;

describe("the reader: only a real revert is no_such_version, only getCode = 0x is no_contract", () => {
  it.each(Object.keys(TRANSIENT))("getChecksum answered with %s", async (name) => {
    handler = faultyChecksum(honest(makeWorld().chain), TRANSIENT[name]);
    expect(await failureOf(createChainReader(url).checksum(CONTRACT, 1))).toBe(EXPECTED[name]);
  });

  it("a real revert (code 3, with and without revert data; -32000 'execution reverted') is no_such_version", async () => {
    const world = makeWorld();
    for (const fault of [
      { error: { code: 3, message: "execution reverted: TAR: version does not exist", data: REVERT_DATA } },
      { error: { code: 3, message: "execution reverted: TAR: version does not exist" } },
      { error: { code: -32000, message: "execution reverted" } },
    ] satisfies Answer[]) {
      handler = faultyChecksum(honest(world.chain), fault);
      expect(await failureOf(createChainReader(url).checksum(CONTRACT, 1))).toBe("no_such_version");
    }
    handler = honest(world.chain);
    expect(await failureOf(createChainReader(url).checksum(CONTRACT, 2))).toBe("no_such_version");
  });

  it("an empty answer for getChecksum where getCode finds no code: no_contract", async () => {
    handler = honest(makeWorld().chain);
    expect(await failureOf(createChainReader(url).checksum(`0x${"11".repeat(20)}` as Address, 1))).toBe("no_contract");
  });

  it("state(): a contract whose totalVersions reverts or answers empty is unexpected, not no_such_version or no_contract", async () => {
    const world = makeWorld();
    for (const fault of [{ error: { code: 3, message: "execution reverted" } }, { result: "0x" }] satisfies Answer[]) {
      handler = (req) => (req.method === "eth_call" ? fault : honest(world.chain)(req));
      expect(await failureOf(createChainReader(url).state(CONTRACT))).toBe("unexpected");
    }
    for (const name of ["HTTP 429", "HTTP 403", "-32005 limit exceeded"]) {
      handler = (req) => (req.method === "eth_getCode" ? TRANSIENT[name] : honest(world.chain)(req));
      expect(await failureOf(createChainReader(url).state(CONTRACT))).toBe("rpc_unreachable");
    }
  });
});

describe("verdicts under transient failures: unverifiable, never not_found or untrusted", () => {
  it.each(Object.keys(TRANSIENT))("the licence's getChecksum answered with %s", async (name) => {
    const world = makeWorld();
    handler = faultyChecksum(honest(world.chain), TRANSIENT[name], CONTRACT);
    const deps = world.deps({ chain: createChainReader(url) });
    for (const presented of [undefined, { version: 1, data: licencePayload() }]) {
      const r = await verifyLicence(LICENCE_ID, deps, presented);
      expect(r.verdict).toBe("unverifiable");
      expect(r.licence).toBeNull();
    }
  });

  it.each(Object.keys(TRANSIENT))("the PROFILE's getChecksum answered with %s", async (name) => {
    const world = makeWorld();
    handler = faultyChecksum(honest(world.chain), TRANSIENT[name], PROFILE_CONTRACT);
    const r = await verifyLicence(LICENCE_ID, world.deps({ chain: createChainReader(url) }));
    expect(r.verdict).toBe("unverifiable");
  });

  it("the licence's contract is missing per getCode: still not_found (a definitive answer)", async () => {
    const world = makeWorld();
    world.chain.contracts.delete(CONTRACT);
    handler = honest(world.chain);
    expect((await verifyLicence(LICENCE_ID, world.deps({ chain: createChainReader(url) }))).verdict).toBe("not_found");
  });
});

describe("a withdrawal notice is never ignored because the node is busy", () => {
  const NOTICE_ID = `urn:tar:eip155.${CHAIN_ID}:${deployedByIssuer(10)}`;
  const NOTICE_CONTRACT = parseTarId(NOTICE_ID).contract;
  function withNotice() {
    const world = makeWorld();
    world.anchor(NOTICE_ID, [buildWithdrawalPayload(ROOT_ID, LICENCE_ID, "court_order", new Date("2026-11-20T10:00:00Z"))]);
    world.notices.set(LICENCE_ID, NOTICE_ID);
    return world;
  }

  it("honest node: withdrawn", async () => {
    const world = withNotice();
    handler = honest(world.chain);
    expect((await verifyLicence(LICENCE_ID, world.deps({ chain: createChainReader(url) }))).verdict).toBe("withdrawn");
  });

  it.each(Object.keys(TRANSIENT))("the notice's getChecksum answered with %s: the check throws, the verdict is unverifiable", async (name) => {
    const world = withNotice();
    handler = faultyChecksum(honest(world.chain), TRANSIENT[name], NOTICE_CONTRACT);
    const chain = createChainReader(url);
    const notice = await world.honestWithdrawal(LICENCE_ID);
    await expect(verifyWithdrawalNotice(notice!, LICENCE_ID, TRUST[0], { chain, chainId: CHAIN_ID })).rejects.toBeInstanceOf(ChainError);
    const r = await verifyLicence(LICENCE_ID, world.deps({ chain }));
    expect(r.verdict).toBe("unverifiable");
    expect(r.licence).toBeNull();
  });
});

describe("a holder key is never treated as absent because the node is busy", () => {
  const FIXTURES = path.resolve(__dirname, "../../ios/LicencaKit/Tests/LicencaKitTests/Fixtures");
  const scenarios = JSON.parse(readFileSync(path.join(FIXTURES, "holder-key-scenarios.json"), "utf8")).scenarios as Array<{
    name: string; licenceId: string; issuer: { id: "oik"; wallet: Address; rootId: string };
    transactions: Record<string, number>; contracts: Record<string, { owner: string; checksums: string[] }>; source: FetchedHolderKey;
  }>;
  const genuine = scenarios.find((s) => s.name === "genuine")!;
  const ledger: Ledger = { contracts: new Map(Object.entries(genuine.contracts)), transactions: new Map(Object.entries(genuine.transactions)) };
  const issuer = { id: genuine.issuer.id, wallet: genuine.issuer.wallet, profileId: null, rootId: genuine.issuer.rootId };
  const RECORD_CONTRACT = parseTarId(genuine.source.id).contract;
  const check = () => checkHolderKey(
    { tarId: genuine.licenceId, licence: {} as never, trust: { issuer: "oik" } as never },
    { chain: createChainReader(url), chainId: CHAIN_ID, trust: [issuer], fetchHolderKey: async () => genuine.source },
  );

  it("honest node: registered", async () => {
    handler = honest(ledger);
    expect((await check()).status).toBe("registered");
  });

  it.each(Object.keys(TRANSIENT))("the key record's getChecksum answered with %s: thrown, and the check is 'unavailable', not 'none'", async (name) => {
    handler = faultyChecksum(honest(ledger), TRANSIENT[name], RECORD_CONTRACT);
    await expect(verifyHolderKey(genuine.source, genuine.licenceId, issuer, { chain: createChainReader(url), chainId: CHAIN_ID })).rejects.toBeInstanceOf(ChainError);
    expect((await check()).status).toBe("unavailable");
  });
});
