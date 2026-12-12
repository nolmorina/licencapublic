/**
 * The browser's public reads (src/lib/client/api.ts) are bounded: a hung `/api/tar/<id>` ends as
 * "unreachable" (verdict `unverifiable`) instead of "Checking…" forever, and an oversized answer is
 * refused. `fetch` is replaced by a fake that never answers until its signal aborts; the 20-second
 * timer is replaced by a signal the test aborts itself. No network.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError, MAX_READ_BYTES, READ_TIMEOUT_MS, browserVerifierDeps, lookupLicenceNumber, readJsonCapped } from "@/lib/client/api";
import { PayloadSourceError, verifyLicence } from "@/lib/licence/verify";
import { CHAIN_ID, LICENCE_ID, TRUST, makeWorld } from "../helpers/fakes";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** Replace the 20 s timer: returns a function that "lets the time pass". */
function controlTimeout() {
  const controllers: AbortController[] = [];
  vi.spyOn(AbortSignal, "timeout").mockImplementation((ms: number) => {
    expect(ms).toBe(READ_TIMEOUT_MS);
    const c = new AbortController();
    controllers.push(c);
    return c.signal;
  });
  return () => { for (const c of controllers) c.abort(new DOMException("timed out", "TimeoutError")); };
}

/** A server whose /api/config answers and every other read hangs until aborted. */
function hangingServer() {
  const asked: string[] = [];
  vi.stubGlobal("fetch", async (url: string | URL, init?: RequestInit) => {
    const u = String(url);
    asked.push(u);
    if (u === "/api/config") return Response.json({ chainId: CHAIN_ID, rpcUrl: "http://127.0.0.1:1", issuers: TRUST });
    return new Promise<Response>((_resolve, reject) => {
      if (!init?.signal) return; // no signal: hangs for ever (the defect)
      init.signal.addEventListener("abort", () => reject(init.signal?.reason));
    });
  });
  return asked;
}

describe("bounded browser reads", () => {
  it("a hung record, notice or register lookup ends as unreachable once the time is up", async () => {
    const elapse = controlTimeout();
    hangingServer();
    const deps = await browserVerifierDeps();
    const latest = deps.fetchLatest(LICENCE_ID);
    const notice = deps.fetchWithdrawal(LICENCE_ID);
    const lookup = lookupLicenceNumber("OIK-700001");
    await new Promise((r) => setTimeout(r, 10));
    elapse();
    await expect(latest).rejects.toBeInstanceOf(PayloadSourceError);
    await expect(notice).rejects.toBeInstanceOf(PayloadSourceError);
    await expect(lookup).rejects.toBeInstanceOf(ApiError);
  });

  it("a verification whose record read hangs ends unverifiable, not 'Checking…' for ever", async () => {
    const elapse = controlTimeout();
    hangingServer();
    const browser = await browserVerifierDeps();
    const world = makeWorld();
    const pending = verifyLicence(LICENCE_ID, world.deps({ fetchLatest: browser.fetchLatest, fetchWithdrawal: browser.fetchWithdrawal }));
    await new Promise((r) => setTimeout(r, 10));
    elapse();
    const r = await pending;
    expect(r.verdict).toBe("unverifiable");
    expect(r.reason).toBe("registry_unreachable");
  });

  it("an answer over the cap is refused, declared or streamed; a normal one is read", async () => {
    const big = JSON.stringify({ x: "a".repeat(MAX_READ_BYTES) });
    await expect(readJsonCapped(new Response(big, { headers: { "Content-Length": String(big.length) } }))).rejects.toThrow(/too large/);
    await expect(readJsonCapped(new Response(new Blob([big]).stream()))).rejects.toThrow(/too large/);
    expect(await readJsonCapped(new Response('{"ok":"Arbër"}'))).toEqual({ ok: "Arbër" });
  });

  it("an oversized record read is a payload source failure", async () => {
    const big = JSON.stringify({ version: 1, data: { x: "a".repeat(MAX_READ_BYTES) }, checksum: "0x" });
    vi.stubGlobal("fetch", async (url: string | URL) =>
      String(url) === "/api/config" ? Response.json({ chainId: CHAIN_ID, rpcUrl: "http://127.0.0.1:1", issuers: TRUST }) : new Response(big));
    const deps = await browserVerifierDeps();
    await expect(deps.fetchLatest(LICENCE_ID)).rejects.toBeInstanceOf(PayloadSourceError);
  });
});
