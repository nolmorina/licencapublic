/** The Content-Security-Policy texts (src/lib/server/csp.ts) sent by src/proxy.ts and next.config.ts. */
import { describe, expect, it } from "vitest";
import { API_POLICY, makeNonce, pagePolicy, rpcOrigin } from "@/lib/server/csp";

function directives(policy: string): Map<string, string[]> {
  const map = new Map<string, string[]>();
  for (const part of policy.split(";")) {
    const [name, ...sources] = part.trim().split(/\s+/);
    expect(map.has(name), `directive ${name} appears once`).toBe(false);
    map.set(name, sources);
  }
  return map;
}

describe("page policy", () => {
  const nonce = makeNonce();

  it("puts the request's nonce and 'strict-dynamic' in script-src, without 'unsafe-inline'", () => {
    const script = directives(pagePolicy({ nonce, dev: false })).get("script-src")!;
    expect(script).toEqual(["'self'", `'nonce-${nonce}'`, "'strict-dynamic'"]);
    expect(script).not.toContain("'unsafe-inline'");
  });

  it("allows 'unsafe-eval' only in development", () => {
    expect(pagePolicy({ nonce, dev: false })).not.toContain("unsafe-eval");
    expect(directives(pagePolicy({ nonce, dev: true })).get("script-src")).toContain("'unsafe-eval'");
  });

  it("has every directive the app relies on, and no nonce in style-src", () => {
    const d = directives(pagePolicy({ nonce, dev: false }));
    expect(d.get("default-src")).toEqual(["'self'"]);
    expect(d.get("style-src")).toEqual(["'self'", "'unsafe-inline'"]);
    expect(d.get("img-src")).toEqual(["'self'", "data:", "blob:"]);
    expect(d.get("font-src")).toEqual(["'self'"]);
    expect(d.get("connect-src")).toEqual(["'self'"]);
    expect(d.get("object-src")).toEqual(["'none'"]);
    expect(d.get("base-uri")).toEqual(["'self'"]);
    expect(d.get("form-action")).toEqual(["'self'"]);
    expect(d.get("frame-ancestors")).toEqual(["'none'"]);
  });

  it("makes a different nonce each time", () => {
    const seen = new Set(Array.from({ length: 50 }, () => makeNonce()));
    expect(seen.size).toBe(50);
    for (const n of seen) expect(n).toMatch(/^[A-Za-z0-9+/]{22}==$/);
  });

  it("refuses a malformed nonce instead of embedding it", () => {
    expect(() => pagePolicy({ nonce: "abc'; script-src *", dev: false })).toThrow();
    expect(() => pagePolicy({ nonce: "", dev: false })).toThrow();
  });
});

describe("connect-src and PUBLIC_CHAIN_RPC_URL", () => {
  const nonce = makeNonce();
  const connect = (setting?: string) => directives(pagePolicy({ nonce, dev: false, publicChainRpcUrl: setting })).get("connect-src");

  it("is the app's own origin when the setting is empty", () => {
    expect(connect(undefined)).toEqual(["'self'"]);
    expect(connect("")).toEqual(["'self'"]);
    expect(connect("   ")).toEqual(["'self'"]);
  });

  it("gains the node's origin (not its path) when set", () => {
    expect(connect("https://node.shadownet.etherlink.com/some/path?x=1")).toEqual(["'self'", "https://node.shadownet.etherlink.com"]);
    expect(connect(" http://192.168.1.20:8545 ")).toEqual(["'self'", "http://192.168.1.20:8545"]);
  });

  it("ignores a malformed setting and never adds a directive or source", () => {
    for (const bad of [
      "not a url",
      "https://a.example; script-src *",
      "https://a.example 'unsafe-inline'",
      "javascript:alert(1)",
      "data:text/plain,hi",
      "wss://node.example",
      "https://user:pw@node.example",
      "*",
      "'self'",
    ]) {
      const policy = pagePolicy({ nonce, dev: false, publicChainRpcUrl: bad });
      const d = directives(policy);
      expect([...d.keys()].length, bad).toBe(10);
      expect(d.get("script-src"), bad).toEqual(["'self'", `'nonce-${nonce}'`, "'strict-dynamic'"]);
      const c = d.get("connect-src")!;
      expect(c[0]).toBe("'self'");
      if (c.length > 1) {
        expect(c).toHaveLength(2);
        expect(c[1]).toMatch(/^https?:\/\/[A-Za-z0-9.\-[\]:]+$/);
      }
    }
  });

  it("rpcOrigin returns only an http(s) origin", () => {
    expect(rpcOrigin("https://a.example:8443/rpc")).toBe("https://a.example:8443");
    expect(rpcOrigin("https://a.example; script-src *")).toBe(null);
    expect(rpcOrigin("ftp://a.example")).toBe(null);
    expect(rpcOrigin(undefined)).toBe(null);
  });
});

describe("API policy", () => {
  it("allows nothing and no framing", () => {
    expect(API_POLICY).toBe("default-src 'none'; frame-ancestors 'none'");
  });
});

describe("proxy", () => {
  async function load() {
    // Next's server modules expect the AsyncLocalStorage global its own runtime provides.
    const { AsyncLocalStorage } = await import("node:async_hooks");
    (globalThis as Record<string, unknown>).AsyncLocalStorage ??= AsyncLocalStorage;
    const { NextRequest } = await import("next/server");
    const { unstable_doesMiddlewareMatch } = await import("next/experimental/testing/server");
    const { proxy, config } = await import("@/proxy");
    return { NextRequest, matches: (url: string, headers?: Record<string, string>) => unstable_doesMiddlewareMatch({ config, url, headers }), proxy };
  }

  it("runs on pages only: not on API routes, static files, icons or prefetches", async () => {
    const { matches } = await load();
    for (const page of ["/", "/v/abc", "/c/abc", "/issuer", "/issuer/new", "/letter/abc", "/certificate/abc", "/n/OIK-100001"])
      expect(matches(page), page).toBe(true);
    for (const other of ["/api", "/api/rpc", "/api/issuer/batch", "/api/tar/x/holder-key/handover", "/_next/static/chunks/a.js", "/_next/image?url=x", "/favicon.ico", "/icon.svg", "/apple-icon.png"])
      expect(matches(other), other).toBe(false);
    expect(matches("/v/abc", { "next-router-prefetch": "1" })).toBe(false);
    expect(matches("/v/abc", { purpose: "prefetch" })).toBe(false);
  });

  it("sends the same policy to the renderer and the browser, with the nonce it hands on", async () => {
    const { NextRequest, proxy } = await load();
    const res = proxy(new NextRequest("http://localhost:3000/v/abc"));
    const policy = res.headers.get("content-security-policy")!;
    const nonce = res.headers.get("x-middleware-request-x-nonce")!;
    expect(policy).toContain(`'nonce-${nonce}'`);
    expect(res.headers.get("x-middleware-request-content-security-policy")).toBe(policy);
    expect(res.headers.get("x-middleware-next")).toBe("1");
    const again = proxy(new NextRequest("http://localhost:3000/v/abc"));
    expect(again.headers.get("x-middleware-request-x-nonce")).not.toBe(nonce);
  });
});
