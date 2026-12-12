/**
 * Server hardening that needs neither the database nor a Registry: NDJSON streams that outlive their
 * reader, capped body reads (with and without Content-Length), the office routes reading a body only
 * after the gate, /api/health hiding operator text from other hosts, and the public test wallets
 * refused off the local chain.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

const TOKEN = "t".repeat(20) + "0123456789abcdef0123";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

/** A request body that never ends, counting how much of it was pulled. */
function endless(chunk = 1024) {
  const state = { pulled: 0 };
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      state.pulled += 1;
      controller.enqueue(new TextEncoder().encode("x".repeat(chunk)));
    },
  }, { highWaterMark: 0 }); // nothing is pulled until someone reads
  return { stream, state };
}

const chunkedRequest = (url: string, stream: ReadableStream<Uint8Array>, headers: Record<string, string> = {}) =>
  new Request(url, { method: "POST", body: stream, headers, duplex: "half" } as RequestInit);

describe("ndjson: the work never depends on the reader", () => {
  it("a reader that cancels mid-run: run still completes, nothing throws, later lines are dropped", async () => {
    const { ndjson } = await import("@/lib/server/http");
    let finished = false;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let done!: () => void;
    const completed = new Promise<void>((r) => (done = r));
    const onThrow = vi.fn((err: unknown) => ({ type: "error", error: String(err) }));
    const res = ndjson<{ type: string; n?: number; error?: string }>(async (send) => {
      try {
        send({ type: "step", n: 1 });
        await gate; // the 4-5 s of anchoring; the browser goes away meanwhile
        send({ type: "step", n: 2 }); // would throw "Invalid state" without the guard
        send({ type: "done" });
        finished = true;
      } finally {
        done();
      }
    }, onThrow);
    const reader = res.body!.getReader();
    const first = await reader.read();
    expect(new TextDecoder().decode(first.value)).toContain('"n":1');
    await reader.cancel();
    release();
    await completed;
    expect(finished).toBe(true);
    expect(onThrow).not.toHaveBeenCalled();
  });

  it("a throw after the reader has gone is not rethrown either", async () => {
    const { ndjson } = await import("@/lib/server/http");
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const onThrow = vi.fn(() => ({ type: "error" }));
    const res = ndjson<{ type: string }>(async () => {
      await gate;
      throw new Error("registry down");
    }, onThrow);
    await res.body!.cancel();
    release();
    await new Promise((r) => setTimeout(r, 10));
    expect(onThrow).toHaveBeenCalledTimes(1); // turned into a line, which is then dropped quietly
  });

  it("a reader that stays: every line arrives and the stream ends", async () => {
    const { ndjson } = await import("@/lib/server/http");
    const res = ndjson<{ n: number }>(async (send) => {
      send({ n: 1 });
      send({ n: 2 });
    }, () => ({ n: -1 }));
    expect((await res.text()).trim().split("\n").map((l) => JSON.parse(l).n)).toEqual([1, 2]);
  });
});

describe("capped body reads", () => {
  it("readBodyText stops at the cap without Content-Length, and refuses a declared length over it", async () => {
    const { readBodyText, BodyTooLargeError } = await import("@/lib/server/http");
    const { stream, state } = endless();
    await expect(readBodyText(chunkedRequest("http://localhost/x", stream), 4096)).rejects.toBeInstanceOf(BodyTooLargeError);
    expect(state.pulled).toBeLessThan(10);
    const declared = new Request("http://localhost/x", { method: "POST", body: "{}", headers: { "content-length": "999999" } });
    await expect(readBodyText(declared, 4096)).rejects.toBeInstanceOf(BodyTooLargeError);
    expect(await readBodyText(new Request("http://localhost/x", { method: "POST", body: "{\"a\":\"é\"}" }), 4096)).toBe("{\"a\":\"é\"}");
  });

  it("/api/rpc answers 413 to a chunked body over 4 KB without reading it all", async () => {
    vi.stubEnv("CHAIN_ID", "31337");
    vi.stubEnv("PUBLIC_BASE_URL", "");
    vi.resetModules();
    const { POST } = await import("@/app/api/rpc/route");
    const { stream, state } = endless();
    const res = await POST(chunkedRequest("http://internal/api/rpc", stream, { host: "localhost:3000" }));
    expect(res.status).toBe(413);
    expect(state.pulled).toBeLessThan(10);
  });
});

describe("office routes read the body only after the gate", () => {
  async function routes() {
    vi.resetModules();
    vi.stubEnv("CHAIN_ID", "31337");
    vi.stubEnv("PUBLIC_BASE_URL", "");
    vi.stubEnv("SERVICE_TOKEN", TOKEN);
    return { licences: await import("@/app/api/issuer/licences/route"), batch: await import("@/app/api/issuer/batch/route") };
  }

  it("without a session or token: 401, and not one chunk of the body is read", async () => {
    const { licences, batch } = await routes();
    for (const POST of [licences.POST, batch.POST]) {
      const { stream, state } = endless();
      const res = await POST(chunkedRequest("http://internal/api/issuer/licences", stream, { host: "localhost:3000" }));
      expect(res.status).toBe(401);
      expect(state.pulled).toBe(0);
    }
  });

  it("a known caller with a body over the cap gets 413, read only up to the cap", async () => {
    const { licences, batch } = await routes();
    for (const POST of [licences.POST, batch.POST]) {
      const { stream, state } = endless(8192);
      const res = await POST(chunkedRequest("http://internal/api/issuer/licences", stream, { host: "localhost:3000", authorization: `Bearer ${TOKEN}` }));
      expect(res.status).toBe(413);
      expect(await res.json()).toEqual({ error: "invalid_input" });
      expect(state.pulled).toBeLessThan(40);
    }
  });
});

describe("/api/health shows operator text to this machine only", () => {
  async function health() {
    vi.resetModules();
    // A testnet without DATABASE_URL: a ConfigError whose message names the setting.
    vi.stubEnv("CHAIN_ID", "127823");
    vi.stubEnv("DATABASE_URL", "");
    return import("@/app/api/health/route");
  }

  it("loopback Host: the problem's text; any other Host: only that there is one", async () => {
    const { GET } = await health();
    const local = await GET(new Request("http://internal/api/health", { headers: { host: "localhost:3000" } }));
    expect(local.status).toBe(503);
    expect((await local.json()).problems.join(" ")).toMatch(/DATABASE_URL/);
    const lan = await GET(new Request("http://internal/api/health", { headers: { host: "192.168.1.20:3000" } }));
    expect(lan.status).toBe(503);
    const body = await lan.json();
    expect(body.problems).toEqual(["setup_problem"]);
    expect(JSON.stringify(body)).not.toMatch(/DATABASE_URL/);
    // The booleans the pages and the Docker healthcheck read are still there.
    expect(body).toMatchObject({ registries: { oik: false, omk: false }, chain: false, chainMatches: false, database: false });
  });
});

describe("configuration: the public local-chain wallets off the local chain", () => {
  it("are refused with ConfigError on any chain but 31337, in any letter case; accepted on 31337", async () => {
    vi.resetModules();
    const { serverConfig, ConfigError, LOCAL_CHAIN_WALLET, LOCAL_CHAIN_WALLET_2 } = await import("@/lib/config");
    vi.stubEnv("CHAIN_ID", "127823");
    vi.stubEnv("DATABASE_URL", "postgres://licenca:example@db.example:5432/licenca");
    vi.stubEnv("ISSUER_WALLET_ADDRESS", "0x1111111111111111111111111111111111111111");
    vi.stubEnv("ISSUER_WALLET_ADDRESS_DOCTORS", "0x2222222222222222222222222222222222222222");
    expect(() => serverConfig()).not.toThrow();
    vi.stubEnv("ISSUER_WALLET_ADDRESS", "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266");
    expect(() => serverConfig()).toThrow(ConfigError);
    expect(() => serverConfig()).toThrow(/ISSUER_WALLET_ADDRESS /);
    vi.stubEnv("ISSUER_WALLET_ADDRESS", "0x1111111111111111111111111111111111111111");
    vi.stubEnv("ISSUER_WALLET_ADDRESS_DOCTORS", "0x70997970C51812dc3A010C7d01b50e0d17dc79C8");
    expect(() => serverConfig()).toThrow(/ISSUER_WALLET_ADDRESS_DOCTORS/);
    // The same two addresses are the defaults, and allowed, on the local chain.
    vi.stubEnv("CHAIN_ID", "31337");
    vi.stubEnv("ISSUER_WALLET_ADDRESS", LOCAL_CHAIN_WALLET);
    vi.stubEnv("ISSUER_WALLET_ADDRESS_DOCTORS", LOCAL_CHAIN_WALLET_2);
    expect(serverConfig().issuers.omk.wallet).toBe(LOCAL_CHAIN_WALLET_2);
  });
});
