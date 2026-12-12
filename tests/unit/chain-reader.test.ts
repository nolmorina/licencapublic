/**
 * The real `createChainReader` (viem) against a scripted JSON-RPC endpoint that this test starts
 * in-process on a random loopback port. It answers the way a node would, or lies, or breaks.
 * Nothing here touches the project's chain.
 */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { verifyLicence } from "@/lib/licence/verify";
import { digestPayload } from "@/lib/registry/canonical";
import { ChainError, createChainReader, type ChainFailure } from "@/lib/registry/chain";
import { parseTarId, type Address } from "@/lib/registry/tar-id";
import { AUTHENTIC_VERDICTS, CHAIN_ID, ISSUER_WALLET, LICENCE_ID, PROFILE_ID, licencePayload, makeWorld } from "../helpers/fakes";

interface RpcRequest { id: number; method: string; params: unknown[] }
type Handler = (req: RpcRequest) => { result: unknown } | { error: { code: number; message: string; data?: string } } | { http: number; body: string };

const SEL = { getChecksum: "0x4c9c2757", totalVersions: "0x0644f83a", owner: "0x8da5cb5b" };
const word = (hex: string) => `0x${hex.replace(/^0x/, "").padStart(64, "0")}`;

/** A node that serves the fake world's contracts. */
function honestNode(world: ReturnType<typeof makeWorld>, chainId = CHAIN_ID): Handler {
  return (req) => {
    if (req.method === "eth_chainId") return { result: `0x${chainId.toString(16)}` };
    const first = (req.params[0] ?? {}) as { to?: string; data?: string };
    if (req.method === "eth_getCode") return { result: world.chain.contracts.has(String(req.params[0]).toLowerCase()) ? "0x6080" : "0x" };
    if (req.method === "eth_getTransactionCount") return { result: `0x${(world.chain.transactions.get(String(req.params[0]).toLowerCase()) ?? 0).toString(16)}` };
    if (req.method === "eth_call") {
      const c = world.chain.contracts.get(String(first.to).toLowerCase());
      const data = String(first.data);
      if (!c) return { result: "0x" };
      if (data.startsWith(SEL.totalVersions)) return { result: word(c.checksums.length.toString(16)) };
      if (data.startsWith(SEL.owner)) return { result: word(c.owner) };
      if (data.startsWith(SEL.getChecksum)) {
        const index = Number(BigInt(`0x${data.slice(10)}`));
        if (index >= c.checksums.length) return { error: { code: 3, message: "execution reverted: TAR: version does not exist" } };
        return { result: c.checksums[index] };
      }
      return { error: { code: 3, message: "execution reverted" } };
    }
    return { error: { code: -32601, message: "Method not found" } };
  };
}

let server: Server;
let url = "";
let handler: Handler = () => ({ http: 500, body: "unset" });
const seen: string[] = [];

beforeAll(async () => {
  server = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => { raw += chunk; });
    req.on("end", () => {
      const parsed = JSON.parse(raw) as Partial<RpcRequest> & { id: number; method: string };
      const call: RpcRequest = { id: parsed.id, method: parsed.method, params: parsed.params ?? [] };
      seen.push(call.method);
      const answer = handler(call);
      if ("http" in answer) {
        res.writeHead(answer.http, { "Content-Type": "text/html" }).end(answer.body);
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: call.id, ...answer }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => { await new Promise((resolve) => server.close(resolve)); });
beforeEach(() => { seen.length = 0; });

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
const EMPTY = `0x${"11".repeat(20)}` as Address;

describe("createChainReader against a well-behaved node", () => {
  it("reads chain id, state (lower-case owner) and checksums counted from 1", async () => {
    const v1 = licencePayload();
    const v2 = licencePayload({ status: "suspended" });
    const world = makeWorld([v1, v2]);
    world.chain.contracts.get(CONTRACT)!.owner = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266";
    handler = honestNode(world);
    const chain = createChainReader(url);
    expect(await chain.chainId()).toBe(CHAIN_ID);
    expect(await chain.state(CONTRACT)).toEqual({ totalVersions: 2, owner: ISSUER_WALLET });
    expect(await chain.checksum(CONTRACT, 1)).toBe(digestPayload(v1).checksum);
    expect(await chain.checksum(CONTRACT, 2)).toBe(digestPayload(v2).checksum);
  });

  it("uses only the read methods the relay allows", async () => {
    const world = makeWorld();
    handler = honestNode(world);
    const r = await verifyLicence(LICENCE_ID, world.deps({ chain: createChainReader(url) }), { version: 1, data: licencePayload() });
    expect(r.verdict).toBe("valid");
    expect(new Set(seen).size).toBeGreaterThan(0);
    for (const method of seen) expect(["eth_call", "eth_chainId", "eth_getCode", "eth_blockNumber", "eth_getTransactionCount"]).toContain(method);
  });

  it("a version that does not exist: no_such_version (3 of 2, and a huge one)", async () => {
    handler = honestNode(makeWorld([licencePayload(), licencePayload({ status: "suspended" })]));
    const chain = createChainReader(url);
    expect(await failureOf(chain.checksum(CONTRACT, 3))).toBe("no_such_version");
    expect(await failureOf(chain.checksum(CONTRACT, 2 ** 40))).toBe("no_such_version");
  });

  it("version 0, negative, fractional, NaN, a string: refused without asking the node", async () => {
    handler = honestNode(makeWorld());
    const chain = createChainReader(url);
    for (const v of [0, -1, 1.5, NaN, Infinity, "1" as unknown as number, null as unknown as number])
      expect(await failureOf(chain.checksum(CONTRACT, v))).toBe("no_such_version");
    expect(seen).toEqual([]);
  });

  it("no contract at the address: no_contract from state and from checksum", async () => {
    handler = honestNode(makeWorld());
    const chain = createChainReader(url);
    expect(await failureOf(chain.state(EMPTY))).toBe("no_contract");
    expect(await failureOf(chain.checksum(EMPTY, 1))).toBe("no_contract");
  });

  it("a contract that is not a TAR (every call reverts): state fails, it is not read as zero versions", async () => {
    handler = (req) => {
      if (req.method === "eth_getCode") return { result: "0x6080" };
      if (req.method === "eth_chainId") return { result: "0x7a69" };
      return { error: { code: 3, message: "execution reverted" } };
    };
    const chain = createChainReader(url);
    await expect(chain.state(CONTRACT)).rejects.toBeInstanceOf(ChainError);
  });
});

describe("createChainReader against a broken or unreachable node", () => {
  it("nothing listens: rpc_unreachable from every call", async () => {
    const dead = createChainReader("http://127.0.0.1:1");
    expect(await failureOf(dead.chainId())).toBe("rpc_unreachable");
    expect(await failureOf(dead.state(CONTRACT))).toBe("rpc_unreachable");
    expect(await failureOf(dead.checksum(CONTRACT, 1))).toBe("rpc_unreachable");
  });

  it("HTTP 500 / 502 / 503: rpc_unreachable", async () => {
    for (const http of [500, 502, 503]) {
      handler = () => ({ http, body: "<html>Bad Gateway</html>" });
      const chain = createChainReader(url);
      expect(await failureOf(chain.chainId())).toBe("rpc_unreachable");
      expect(await failureOf(chain.state(CONTRACT))).toBe("rpc_unreachable");
      expect(await failureOf(chain.checksum(CONTRACT, 1))).toBe("rpc_unreachable");
    }
  });

  it("HTTP 200 with a body that is not JSON-RPC, 403, 404, 429: a ChainError, never a value", async () => {
    for (const answer of [{ http: 200, body: "<html>login</html>" }, { http: 403, body: "forbidden" }, { http: 404, body: "nope" }, { http: 429, body: "slow down" }]) {
      handler = () => answer;
      const chain = createChainReader(url);
      await expect(chain.chainId()).rejects.toBeInstanceOf(ChainError);
      await expect(chain.state(CONTRACT)).rejects.toBeInstanceOf(ChainError);
      await expect(chain.checksum(CONTRACT, 1)).rejects.toBeInstanceOf(ChainError);
    }
  });

  it("the node breaks between the state read and the checksum read: the checksum call fails as unreachable", async () => {
    const world = makeWorld();
    const honest = honestNode(world);
    handler = (req) => {
      const data = String((req.params[0] as { data?: string } | undefined)?.data ?? "");
      return data.startsWith(SEL.getChecksum) ? { http: 503, body: "down" } : honest(req);
    };
    const chain = createChainReader(url);
    expect((await chain.state(CONTRACT)).totalVersions).toBe(1);
    expect(await failureOf(chain.checksum(CONTRACT, 1))).toBe("rpc_unreachable");
  });
});

describe("verifyLicence through the real reader, with a node that misbehaves", () => {
  const notAuthentic = (verdict: string) => expect(AUTHENTIC_VERDICTS as readonly string[]).not.toContain(verdict);

  it("a node answering for a different chain id: unverifiable / wrong_chain, and no contract is read", async () => {
    const world = makeWorld();
    handler = honestNode(world, 1);
    const r = await verifyLicence(LICENCE_ID, world.deps({ chain: createChainReader(url) }));
    expect(r.verdict).toBe("unverifiable");
    expect(r.reason).toBe("wrong_chain");
    expect(seen.filter((m) => m !== "eth_chainId")).toEqual([]);
  });

  it("unreachable node: unverifiable / rpc_unreachable, also with a genuine file in hand", async () => {
    const world = makeWorld();
    const dead = world.deps({ chain: createChainReader("http://127.0.0.1:1") });
    for (const presented of [undefined, { version: 1, data: licencePayload() }]) {
      const r = await verifyLicence(LICENCE_ID, dead, presented);
      expect(r.verdict).toBe("unverifiable");
      expect(r.reason).toBe("rpc_unreachable");
      expect(r.latest).toBeNull();
      expect(r.licence).toBeNull();
    }
  });

  it("node returns errors, HTML, or an empty result for every call: never authentic", async () => {
    const world = makeWorld();
    const scripts: Handler[] = [
      () => ({ http: 500, body: "x" }),
      () => ({ http: 200, body: "<html></html>" }),
      () => ({ error: { code: -32005, message: "rate limit exceeded" } }),
      (req) => (req.method === "eth_chainId" ? { result: "0x7a69" } : { error: { code: -32005, message: "rate limit exceeded" } }),
      (req) => (req.method === "eth_chainId" ? { result: "0x7a69" } : { result: "0x" }),
      (req) => (req.method === "eth_chainId" ? { result: "0x7a69" } : req.method === "eth_getCode" ? { result: "0x6080" } : { result: "0x" }),
      (req) => (req.method === "eth_chainId" ? { result: "0x7a69" } : req.method === "eth_getCode" ? { result: "0x6080" } : { result: null }),
      (req) => (req.method === "eth_chainId" ? { result: "not hex" } : { result: "0x" }),
    ];
    for (const script of scripts) {
      handler = script;
      const deps = world.deps({ chain: createChainReader(url) });
      notAuthentic((await verifyLicence(LICENCE_ID, deps)).verdict);
      notAuthentic((await verifyLicence(LICENCE_ID, deps, { version: 1, data: licencePayload() })).verdict);
    }
  });

  it("node breaks only on getChecksum: unverifiable, not tampered and not authentic", async () => {
    const world = makeWorld();
    const honest = honestNode(world);
    handler = (req) => {
      const data = String((req.params[0] as { data?: string } | undefined)?.data ?? "");
      return data.startsWith(SEL.getChecksum) ? { http: 503, body: "down" } : honest(req);
    };
    const deps = world.deps({ chain: createChainReader(url) });
    for (const presented of [undefined, { version: 1, data: licencePayload() }]) {
      const r = await verifyLicence(LICENCE_ID, deps, presented);
      expect(r.verdict).toBe("unverifiable");
      expect(r.reason).toBe("rpc_unreachable");
    }
  });

  it("a node that returns all-zero checksums, or the wrong record's checksum: tampered", async () => {
    const world = makeWorld();
    const honest = honestNode(world);
    for (const fake of [word("0"), digestPayload(world.profile).checksum]) {
      handler = (req) => {
        const first = (req.params[0] ?? {}) as { to?: string; data?: string };
        return String(first.data).startsWith(SEL.getChecksum) && first.to?.toLowerCase() === CONTRACT ? { result: fake } : honest(req);
      };
      const r = await verifyLicence(LICENCE_ID, world.deps({ chain: createChainReader(url) }));
      expect(r.verdict).toBe("tampered");
    }
  });

  it("the profile's contract is missing on the node: not authentic", async () => {
    const world = makeWorld();
    world.chain.contracts.delete(parseTarId(PROFILE_ID).contract);
    handler = honestNode(world);
    const r = await verifyLicence(LICENCE_ID, world.deps({ chain: createChainReader(url) }));
    notAuthentic(r.verdict);
    expect(r.verdict).toBe("untrusted");
  });
});

describe("blockHash (the server's chain epoch)", () => {
  const HASH = `0x${"ab".repeat(32)}`;
  it("answers the block's hash, null only when the node says there is no such block", async () => {
    handler = (req) => req.method !== "eth_getBlockByNumber" ? { error: { code: -32601, message: "Method not found" } }
      : req.params[0] === "0x1" ? { result: { number: "0x1", hash: HASH.toUpperCase().replace("0X", "0x") } } : { result: null };
    const chain = createChainReader(url);
    expect(await chain.blockHash(1)).toBe(HASH);
    expect(await chain.blockHash(2)).toBeNull();
  });

  it("a node failure or a broken answer is a ChainError, never null", async () => {
    expect(await failureOf(createChainReader("http://127.0.0.1:1").blockHash(1))).toBe("rpc_unreachable");
    for (const http of [500, 503, 429]) {
      handler = () => ({ http, body: "down" });
      expect(await failureOf(createChainReader(url).blockHash(1))).toBe("rpc_unreachable");
    }
    for (const result of [{ number: "0x2", hash: HASH }, { number: "0x1" }, { number: "0x1", hash: "0x12" }, "0x1", { number: "zz", hash: HASH }]) {
      handler = () => ({ result });
      expect(await failureOf(createChainReader(url).blockHash(1))).toBe("unexpected");
    }
    handler = () => ({ error: { code: -32603, message: "Internal error" } });
    await expect(createChainReader(url).blockHash(1)).rejects.toBeInstanceOf(ChainError);
  });
});
