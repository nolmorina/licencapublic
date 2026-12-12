/**
 * The per-client limit on the public reads (/api/rpc, GETs under /api/tar/, /api/register), and the
 * rule that a 429 from any of them never becomes a wrong verdict: the browser treats it as a source
 * it could not read (`unverifiable`), never as "no such record", "untrusted", "tampered", an
 * ignored withdrawal notice or "no holder key". No Registry, no chain, no database: `fetch` is a
 * fake, and the chain is either the fakes' FakeChain or a local HTTP server answering like the relay.
 */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { ApiError, browserVerifierDeps, lookupLicenceNumber } from "@/lib/client/api";
import { holderKeyInBrowser } from "@/lib/client/holder-key-api";
import { verifyStanding } from "@/lib/licence/standing";
import { PayloadSourceError, verifyLicence, type VerificationResult } from "@/lib/licence/verify";
import { ChainError, createChainReader } from "@/lib/registry/chain";
import { PUBLIC_LIMITS, limitPublic, publicLimitKeys, resetPublicLimits, takePublic } from "@/lib/server/auth/limits";
import { CHAIN_ID, LICENCE_ID, TRUST, deployedByIssuer, licencePayload, makeWorld } from "../helpers/fakes";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  resetPublicLimits();
});

const from = (client: string, url = "http://internal/api/tar/x") => new Request(url, { headers: { host: "localhost:3000", "x-forwarded-for": client } });
const T0 = 1_800_000_000_000;

/** Use up `bucket` for `client` in the window that starts at `start`. */
function exhaust(client: string, bucket: "relay" | "reads", start = T0) {
  for (let i = 0; i < PUBLIC_LIMITS[bucket]; i += 1) expect(takePublic(from(client), bucket, start)).toBe(0);
}

describe("the public limiter", () => {
  it("lets a client make its whole allowance, then answers 429 rate_limited with Retry-After", async () => {
    exhaust("10.0.0.1", "reads");
    const res = limitPublic(from("10.0.0.1"), "reads", T0 + 15_000) as Response;
    expect(res.status).toBe(429);
    expect(await res.json()).toEqual({ error: "rate_limited" });
    expect(res.headers.get("Retry-After")).toBe("45");
    expect(res.headers.get("Cache-Control")).toBe("no-store");
  });

  it("the allowances are generous: 1,200 relay calls and 600 reads per client per minute", () => {
    expect(PUBLIC_LIMITS).toMatchObject({ relay: 1_200, reads: 600, windowMs: 60_000 });
  });

  it("counts each client and each bucket on its own, and starts over when the window has passed", () => {
    exhaust("10.0.0.1", "reads");
    expect(takePublic(from("10.0.0.1"), "reads", T0 + 1)).toBeGreaterThan(0);
    expect(takePublic(from("10.0.0.2"), "reads", T0 + 1)).toBe(0);
    expect(takePublic(from("10.0.0.1"), "relay", T0 + 1)).toBe(0);
    expect(takePublic(from("10.0.0.1"), "reads", T0 + PUBLIC_LIMITS.windowMs)).toBe(0);
  });

  it("a refused request is not counted, and Retry-After is at least one second", () => {
    exhaust("10.0.0.1", "relay");
    for (let i = 0; i < 50; i += 1) expect(takePublic(from("10.0.0.1"), "relay", T0 + 59_999)).toBe(1);
    expect(takePublic(from("10.0.0.1"), "relay", T0 + 60_000)).toBe(0);
  });

  it("its memory is bounded: finished windows are pruned, and live ones are capped", () => {
    for (let i = 0; i < 3_000; i += 1) takePublic(from(`10.1.${i >> 8}.${i & 255}`), "reads", T0);
    expect(publicLimitKeys()).toBe(3_000);
    takePublic(from("10.2.0.1"), "reads", T0 + PUBLIC_LIMITS.windowMs + 1);
    expect(publicLimitKeys()).toBe(1);
    for (let i = 0; i < 12_000; i += 1) takePublic(from(`10.3.${i >> 8}.${i & 255}`), "reads", T0 + PUBLIC_LIMITS.windowMs + 2);
    expect(publicLimitKeys()).toBeLessThanOrEqual(10_001);
  });
});

describe("the public routes answer 429 over the limit, before any read", () => {
  async function routes() {
    vi.resetModules();
    vi.stubEnv("CHAIN_ID", "31337");
    vi.stubEnv("PUBLIC_BASE_URL", "");
    vi.stubEnv("CHAIN_RPC_URL", "http://127.0.0.1:9/never-called");
    return {
      rpc: await import("@/app/api/rpc/route"),
      tar: await import("@/app/api/tar/[id]/route"),
      version: await import("@/app/api/tar/[id]/versions/[n]/route"),
      withdrawal: await import("@/app/api/tar/[id]/withdrawal/route"),
      holderKey: await import("@/app/api/tar/[id]/holder-key/route"),
      register: await import("@/app/api/register/route"),
    };
  }

  it("/api/rpc: 429 once the client used 1,200 calls; others still served", async () => {
    const upstream = vi.fn(async () => new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: "0x7a69" })));
    vi.stubGlobal("fetch", upstream);
    const { rpc } = await routes();
    const call = (client: string) => rpc.POST(new Request("http://internal/api/rpc", {
      method: "POST",
      headers: { host: "localhost:3000", "content-type": "application/json", "x-forwarded-for": client },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] }),
    }));
    exhaust("10.0.0.9", "relay", Date.now());
    const refused = await call("10.0.0.9");
    expect(refused.status).toBe(429);
    expect(await refused.json()).toEqual({ error: "rate_limited" });
    expect(Number(refused.headers.get("Retry-After"))).toBeGreaterThan(0);
    expect(upstream).not.toHaveBeenCalled();
    expect((await call("10.0.0.10")).status).toBe(200);
    expect(upstream).toHaveBeenCalledTimes(1);
  });

  it("every GET under /api/tar/ and /api/register: 429 over the limit; under it the route runs as before", async () => {
    const r = await routes();
    const id = "not-a-tar-id"; // the route answers 404 without asking any Registry
    const get = (client: string) => [
      () => r.tar.GET(from(client), { params: Promise.resolve({ id }) }),
      () => r.version.GET(from(client), { params: Promise.resolve({ id, n: "1" }) }),
      () => r.withdrawal.GET(from(client), { params: Promise.resolve({ id }) }),
      () => r.holderKey.GET(from(client), { params: Promise.resolve({ id }) }),
      () => r.register.GET(from(client, "http://internal/api/register?number=nope")),
    ];
    for (const route of get("10.0.0.20")) expect([404, 400]).toContain((await route()).status);
    exhaust("10.0.0.21", "reads", Date.now());
    for (const route of get("10.0.0.21")) {
      const res = await route();
      expect(res.status).toBe(429);
      expect(await res.json()).toEqual({ error: "rate_limited" });
      expect(Number(res.headers.get("Retry-After"))).toBeGreaterThan(0);
    }
  });
});

// --- What the browser makes of a 429 ------------------------------------------------------------

const rateLimited = () => new Response(JSON.stringify({ error: "rate_limited" }), {
  status: 429, headers: { "Content-Type": "application/json", "Retry-After": "30" },
});

/** The app's API as the browser sees it: config answers; the paths matching `limited` answer 429. */
function server(limited: (url: string) => boolean, honest: (url: string) => Promise<Response> = async () => new Response("{}", { status: 500 })) {
  vi.stubGlobal("fetch", async (url: string | URL) => {
    const u = String(url);
    if (u.startsWith("/api/config")) return Response.json({ chainId: CHAIN_ID, rpcUrl: "http://127.0.0.1:1", issuers: TRUST });
    return limited(u) ? rateLimited() : honest(u);
  });
}

describe("a 429 in the browser is a source that could not be read", () => {
  it("record, version and notice reads reject with PayloadSourceError (not null, which would mean 'none')", async () => {
    server(() => true);
    const deps = await browserVerifierDeps();
    await expect(deps.fetchLatest(LICENCE_ID)).rejects.toBeInstanceOf(PayloadSourceError);
    await expect(deps.fetchWithdrawal(LICENCE_ID)).rejects.toBeInstanceOf(PayloadSourceError);
  });

  it("verifyLicence: a rate-limited notice read is unverifiable, never a notice ignored and 'valid'", async () => {
    const world = makeWorld();
    server((u) => u.endsWith("/withdrawal"));
    const browser = await browserVerifierDeps();
    const r = await verifyLicence(LICENCE_ID, world.deps({ fetchWithdrawal: browser.fetchWithdrawal }));
    expect(r.verdict).toBe("unverifiable");
    expect(r.reason).toBe("registry_unreachable");
  });

  it("verifyLicence: a rate-limited record read is unverifiable, never not_found, tampered or untrusted", async () => {
    const world = makeWorld();
    server(() => true);
    const browser = await browserVerifierDeps();
    const r = await verifyLicence(LICENCE_ID, world.deps({ fetchLatest: browser.fetchLatest }));
    expect(r.verdict).toBe("unverifiable");
    expect(r.reason).toBe("registry_unreachable");
    // The profile read too: a licence whose profile cannot be read is unverifiable, not untrusted.
    const onlyProfile = await verifyLicence(LICENCE_ID, world.deps({
      fetchLatest: (id) => (id === LICENCE_ID ? world.honestLatest(id) : browser.fetchLatest(id)),
    }));
    expect(onlyProfile.verdict).toBe("unverifiable");
    expect(onlyProfile.reason).toBe("profile_unreadable");
  });

  it("register lookup: a 429 is an error to try again ('unexpected'), never 'no licence with this number'", async () => {
    server((u) => u.startsWith("/api/register"));
    const lookup = lookupLicenceNumber("OIK-700001");
    await expect(lookup).rejects.toBeInstanceOf(ApiError);
    await expect(lookup).rejects.toMatchObject({ code: "unexpected" });
  });

  it("holder key: a rate-limited read is 'unavailable', never 'none'", async () => {
    server((u) => u.endsWith("/holder-key"));
    const licence = { tarId: LICENCE_ID, licence: licencePayload(), trust: { issuer: "oik" } } as unknown as VerificationResult;
    expect(await holderKeyInBrowser(licence)).toEqual({ status: "unavailable" });
  });

  it("good-standing certificate: a rate-limited certificate read is unverifiable, never not_found", async () => {
    const world = makeWorld();
    const certificate = `urn:tar:eip155.${CHAIN_ID}:${deployedByIssuer(10)}`;
    world.anchor(certificate, [{ any: "certificate" }]);
    server(() => true);
    const browser = await browserVerifierDeps();
    const r = await verifyStanding(certificate, "k", world.deps({ fetchLatest: browser.fetchLatest }));
    expect(r.verdict).toBe("unverifiable");
    expect(r.reason).toBe("registry_unreachable");
  });
});

describe("a 429 from the relay is a node that refused: rpc_unreachable, verdict unverifiable", () => {
  // A stand-in for /api/rpc whose client is over its limit: every call gets the limiter's own 429
  // (Retry-After 1 s, so viem's one retry waits a second and is refused again).
  let node: Server;
  let url: string;
  let refused = 0;
  const FIXED = Date.now();
  beforeAll(async () => {
    node = createServer((req, res) => {
      req.resume();
      req.on("end", async () => {
        resetPublicLimits();
        exhaust("unknown", "relay", FIXED);
        const answer = limitPublic(new Request("http://internal/api/rpc", { method: "POST" }), "relay", FIXED + 59_500) as Response;
        if (answer.status === 429) refused += 1;
        res.writeHead(answer.status, Object.fromEntries(answer.headers)).end(await answer.text());
      });
    });
    await new Promise<void>((r) => node.listen(0, "127.0.0.1", r));
    url = `http://127.0.0.1:${(node.address() as AddressInfo).port}`;
  });
  afterAll(async () => { await new Promise((r) => node.close(r)); });

  it("every chain read fails as rpc_unreachable, and a verification ends unverifiable", async () => {
    const chain = createChainReader(url);
    const failure = await chain.chainId().then(() => null, (err: unknown) => err);
    expect(failure).toBeInstanceOf(ChainError);
    expect((failure as ChainError).failure).toBe("rpc_unreachable");
    expect(refused).toBe(2); // the call and viem's one retry, both answered 429
    const r = await verifyLicence(LICENCE_ID, makeWorld().deps({ chain }));
    expect(r.verdict).toBe("unverifiable");
    expect(r.reason).toBe("rpc_unreachable");
  }, 20_000);
});
