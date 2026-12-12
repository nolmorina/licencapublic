/**
 * The chain relay (/api/rpc): it forwards only the exact call shapes the verifiers send, rebuilt
 * from validated parts, and only when addressed by a name it knows. The upstream node is a stub
 * (global fetch), so nothing here touches the project's chain. The shapes the real callers send are
 * taken from the real `createChainReader` (viem) against a recording server, and from the iPhone
 * app's ChainReader.swift (the shapes its fixtures replay).
 */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createChainReader } from "@/lib/registry/chain";
import type { Address } from "@/lib/registry/tar-id";

const CONTRACT = `0x${"5f".repeat(20)}` as Address;
const WALLET = "0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266";

async function relay(env: Record<string, string> = {}) {
  vi.resetModules();
  vi.unstubAllEnvs();
  vi.stubEnv("CHAIN_ID", "31337");
  vi.stubEnv("PUBLIC_BASE_URL", env.PUBLIC_BASE_URL ?? "");
  vi.stubEnv("CHAIN_RPC_URL", "http://127.0.0.1:9/never-called");
  return import("@/app/api/rpc/route");
}

/** The node: records what reaches it and answers with a harmless result. */
const upstream: { method: string; params: unknown; id: unknown }[] = [];
function stubNode() {
  upstream.length = 0;
  vi.stubGlobal("fetch", vi.fn(async (_url: string, init: { body: string }) => {
    const call = JSON.parse(init.body) as { method: string; params: unknown; id: unknown };
    upstream.push(call);
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: call.id, result: "0x1" }), { status: 200 });
  }));
}

const post = async (body: unknown, headers: Record<string, string> = { host: "localhost:3000" }) => {
  const { POST } = await relay();
  const res = await POST(new Request("http://internal/api/rpc", {
    method: "POST", headers: { "content-type": "application/json", ...headers }, body: typeof body === "string" ? body : JSON.stringify(body),
  }));
  return { status: res.status, body: (await res.json()) as { result?: unknown; error?: { code: number } | string } };
};
const call = (method: string, params?: unknown, id: unknown = 1) => post({ jsonrpc: "2.0", id, method, ...(params === undefined ? {} : { params }) });

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

// What createChainReader really sends, captured before fetch is stubbed.
const captured: { method: string; params?: unknown }[] = [];
let server: Server;
beforeAll(async () => {
  server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => { raw += c; });
    req.on("end", () => {
      const c = JSON.parse(raw) as { id: number; method: string; params?: unknown[] };
      captured.push({ method: c.method, ...(c.params === undefined ? {} : { params: c.params }) });
      const word = (n: string) => `0x${n.padStart(64, "0")}`;
      const result = c.method === "eth_chainId" ? "0x7a69" : c.method === "eth_getCode" ? "0x6080" : c.method === "eth_getTransactionCount" ? "0x3"
        : String((c.params?.[0] as { data: string }).data).startsWith("0x8da5cb5b") ? word(WALLET.slice(2)) : word("ab");
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: c.id, result }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const chain = createChainReader(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  await chain.chainId();
  await chain.state(CONTRACT);
  await chain.checksum(CONTRACT, 2);
  await chain.transactionCount(WALLET as Address);
});
afterAll(async () => { await new Promise((r) => server.close(r)); });

describe("/api/rpc forwards the verifiers' calls", () => {
  it("every call the real chain reader (viem) makes is forwarded, unchanged in meaning", async () => {
    expect(new Set(captured.map((c) => c.method))).toEqual(new Set(["eth_chainId", "eth_getCode", "eth_call", "eth_getTransactionCount"]));
    for (const c of captured) {
      stubNode();
      const res = await call(c.method, c.params);
      expect(res.body.result, JSON.stringify(c)).toBe("0x1");
      expect(upstream).toHaveLength(1);
      expect(upstream[0].method).toBe(c.method);
      expect(upstream[0].params).toEqual(c.params ?? []);
    }
  });

  it("the iPhone app's calls (ChainReader.swift) are forwarded", async () => {
    const swift: [string, unknown[]][] = [
      ["eth_chainId", []],
      ["eth_getCode", [CONTRACT, "latest"]],
      ["eth_getTransactionCount", [WALLET, "latest"]],
      ["eth_call", [{ data: "0x0644f83a", to: CONTRACT }, "latest"]],
      ["eth_call", [{ data: "0x8da5cb5b", to: CONTRACT }, "latest"]],
      ["eth_call", [{ data: `0x4c9c2757${"1".padStart(64, "0")}`, to: CONTRACT }, "latest"]],
      ["eth_blockNumber", []],
    ];
    for (const [method, params] of swift) {
      stubNode();
      expect((await call(method, params)).body.result, method).toBe("0x1");
      expect(upstream[0].params).toEqual(params);
    }
  });
});

describe("/api/rpc refuses every other shape with -32602 and forwards nothing", () => {
  const code = `0x${"60".repeat(40)}`;
  const refused: [string, string, unknown][] = [
    ["state override (own bytecode at the contract)", "eth_call", [{ to: CONTRACT, data: "0x0644f83a" }, "latest", { [CONTRACT]: { code } }]],
    ["state override as an empty object", "eth_call", [{ to: CONTRACT, data: "0x0644f83a" }, "latest", {}]],
    ["block override (fourth parameter)", "eth_call", [{ to: CONTRACT, data: "0x0644f83a" }, "latest", {}, { time: "0x1" }]],
    ["no `to`: data runs as init code", "eth_call", [{ data: code }, "latest"]],
    ["`to` null", "eth_call", [{ to: null, data: "0x0644f83a" }, "latest"]],
    ["`from`", "eth_call", [{ from: WALLET, to: CONTRACT, data: "0x0644f83a" }, "latest"]],
    ["`gas`", "eth_call", [{ to: CONTRACT, data: "0x0644f83a", gas: "0xffffffff" }, "latest"]],
    ["`value`", "eth_call", [{ to: CONTRACT, data: "0x0644f83a", value: "0x1" }, "latest"]],
    ["`input` instead of data", "eth_call", [{ to: CONTRACT, input: "0x0644f83a" }, "latest"]],
    ["`__proto__` key", "eth_call", JSON.parse(`[{"to":"${CONTRACT}","data":"0x0644f83a","__proto__":{"x":1}},"latest"]`)],
    ["data too long", "eth_call", [{ to: CONTRACT, data: `0x0644f83a${"00".repeat(200)}` }, "latest"]],
    ["data odd length", "eth_call", [{ to: CONTRACT, data: "0x0644f83" }, "latest"]],
    ["data shorter than a selector", "eth_call", [{ to: CONTRACT, data: "0x" }, "latest"]],
    ["data not hex", "eth_call", [{ to: CONTRACT, data: "0x0644f8zz" }, "latest"]],
    ["address not 20 bytes", "eth_call", [{ to: "0x1234", data: "0x0644f83a" }, "latest"]],
    ["block tag pending", "eth_call", [{ to: CONTRACT, data: "0x0644f83a" }, "pending"]],
    ["block number", "eth_call", [{ to: CONTRACT, data: "0x0644f83a" }, "0x1"]],
    ["block object (EIP-1898)", "eth_call", [{ to: CONTRACT, data: "0x0644f83a" }, { blockHash: `0x${"00".repeat(32)}` }]],
    ["no block tag", "eth_call", [{ to: CONTRACT, data: "0x0644f83a" }]],
    ["call object is an array", "eth_call", [[CONTRACT, "0x0644f83a"], "latest"]],
    ["eth_getCode extra parameter", "eth_getCode", [CONTRACT, "latest", "x"]],
    ["eth_getCode bad address", "eth_getCode", ["0xzz", "latest"]],
    ["eth_getCode earliest", "eth_getCode", [CONTRACT, "earliest"]],
    ["eth_getTransactionCount object", "eth_getTransactionCount", [{ address: WALLET }, "latest"]],
    ["eth_chainId with a parameter", "eth_chainId", ["x"]],
    ["eth_blockNumber with a parameter", "eth_blockNumber", [true]],
  ];
  for (const [name, method, params] of refused)
    it(name, async () => {
      stubNode();
      const res = await call(method, params, 7);
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ id: 7, error: { code: -32602 } });
      expect(res.body.result).toBeUndefined();
      expect(upstream).toHaveLength(0);
    });

  it("other methods stay -32601; a bad id or a batch is 400; nothing is forwarded", async () => {
    stubNode();
    expect((await call("eth_sendRawTransaction", ["0x00"])).body).toMatchObject({ error: { code: -32601 } });
    expect((await call("eth_chainId", [], { nested: 1 })).status).toBe(400);
    expect((await call("eth_chainId", [], "x".repeat(65))).status).toBe(400);
    expect((await post([{ jsonrpc: "2.0", id: 1, method: "eth_chainId" }])).status).toBe(400);
    expect(upstream).toHaveLength(0);
  });
});

describe("/api/rpc answers only names it knows (as the office does)", () => {
  it("refuses a foreign Host (DNS rebinding) and a write from another site's page", async () => {
    stubNode();
    const ok = { jsonrpc: "2.0", id: 1, method: "eth_chainId" };
    for (const host of ["evil.example:3000", "localhost.evil.example", ""])
      expect((await post(ok, { host })).status, host).toBe(403);
    expect((await post(ok, { host: "localhost:3000", origin: "http://evil.example" })).status).toBe(403);
    expect(upstream).toHaveLength(0);
    // This machine's names, the site's own page, and a client that sends no Origin (the iPhone app).
    const allowed: Record<string, string>[] = [{ host: "localhost:3000" }, { host: "127.0.0.1:3000", origin: "http://127.0.0.1:3000" }, { host: "localhost:3000", origin: "http://localhost:3000" }];
    for (const headers of allowed)
      expect((await post(ok, headers)).body.result).toBe("0x1");
  });

  it("a phone on the LAN reaches it through PUBLIC_BASE_URL", async () => {
    stubNode();
    const { POST } = await relay({ PUBLIC_BASE_URL: "http://192.168.1.20:3000" });
    const res = await POST(new Request("http://internal/api/rpc", {
      method: "POST", headers: { host: "192.168.1.20:3000", "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_call", params: [{ to: CONTRACT, data: "0x0644f83a" }, "latest"] }),
    }));
    expect(((await res.json()) as { result: string }).result).toBe("0x1");
  });
});
