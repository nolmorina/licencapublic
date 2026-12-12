/**
 * Who may reach the office API at all (Host and Origin), and the service-token path. Neither needs
 * the database: a request without a session cookie is refused before any query, and the token
 * path asks none.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

const TOKEN = "t".repeat(20) + "0123456789abcdef0123";

async function gate(env: Record<string, string> = {}) {
  vi.resetModules();
  vi.unstubAllEnvs();
  vi.stubEnv("PUBLIC_BASE_URL", env.PUBLIC_BASE_URL ?? "");
  vi.stubEnv("SERVICE_TOKEN", env.SERVICE_TOKEN ?? "");
  vi.stubEnv("CHAIN_ID", "31337");
  const http = await import("@/lib/server/http");
  const guard = await import("@/lib/server/auth/guard");
  return { ...http, ...guard };
}

const req = (host: string, init: { method?: string; origin?: string; auth?: string; path?: string } = {}) =>
  new Request(`http://internal${init.path ?? "/api/issuer/licences"}`, {
    method: init.method ?? "GET",
    headers: { host, ...(init.origin ? { origin: init.origin } : {}), ...(init.auth ? { authorization: init.auth } : {}) },
  });

afterEach(() => vi.unstubAllEnvs());

describe("office gate: Host and Origin (denyForeignCaller), before any account check", () => {
  it("answers this machine's own names; refuses any other Host with 403", async () => {
    const { denyForeignCaller } = await gate();
    for (const host of ["localhost:3000", "127.0.0.1:3000", "[::1]:3000", "app.localhost:3000"]) expect(denyForeignCaller(req(host))).toBeNull();
    for (const host of ["evil.example:3000", "192.168.1.20:3000", "localhost.evil.example:3000", ""])
      expect(denyForeignCaller(req(host))?.status).toBe(403);
  });

  it("refuses a write from another site's page, and allows the site's own and a script's", async () => {
    const { denyForeignCaller } = await gate();
    const post = (origin?: string) => denyForeignCaller(req("localhost:3000", { method: "POST", origin }));
    expect(post("http://evil.example")?.status).toBe(403);
    expect(post("http://localhost:5100")?.status).toBe(403);
    expect(post("null")?.status).toBe(403);
    expect(post("http://localhost:3000")).toBeNull();
    expect(post()).toBeNull();
  });

  it("every refusal is 403 { error: \"forbidden\" }, like every other 403 (not \"unauthorised\", which is the 401 of a missing session)", async () => {
    const { denyForeignCaller } = await gate();
    for (const r of [req("evil.example:3000"), req("localhost:3000", { method: "POST", origin: "http://evil.example" }), req("", { method: "POST" })]) {
      const res = denyForeignCaller(r) as Response;
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: "forbidden" });
    }
  });

  it("a DNS-rebinding page (its own domain in Host and Origin) is refused", async () => {
    const { denyForeignCaller } = await gate();
    expect(denyForeignCaller(req("evil.example:3000", { method: "POST", origin: "http://evil.example:3000" }))?.status).toBe(403);
  });

  it("the published host of PUBLIC_BASE_URL is always allowed (accounts protect it); others still refused", async () => {
    const { denyForeignCaller } = await gate({ PUBLIC_BASE_URL: "http://192.168.1.20:3000" });
    expect(denyForeignCaller(req("192.168.1.20:3000"))).toBeNull();
    expect(denyForeignCaller(req("192.168.1.21:3000"))?.status).toBe(403);
    expect(denyForeignCaller(req("evil.example:3000"))?.status).toBe(403);
  });
});

describe("office gate: who is calling (officeActor)", () => {
  it("no session cookie: 401 on every office route, also from the published host", async () => {
    const { officeActor } = await gate({ PUBLIC_BASE_URL: "http://192.168.1.20:3000" });
    expect(((await officeActor(req("localhost:3000"), "licences.read")) as Response).status).toBe(401);
    expect(((await officeActor(req("192.168.1.20:3000"), "licences.read")) as Response).status).toBe(401);
    expect(((await officeActor(req("localhost:3000"), null)) as Response).status).toBe(401);
    expect(((await officeActor(req("evil.example:3000"), null)) as Response).status).toBe(403);
  });

  it("a malformed cookie is no session", async () => {
    const { officeActor } = await gate();
    const r = new Request("http://internal/api/issuer/licences", { headers: { host: "localhost:3000", cookie: "licenca_staff=../../etc" } });
    expect(((await officeActor(r, null)) as Response).status).toBe(401);
  });

  it("the service path does not exist while SERVICE_TOKEN is empty", async () => {
    const { officeActor } = await gate();
    const r = req("localhost:3000", { auth: `Bearer ${TOKEN}`, path: "/api/issuer/licences?issuer=oik" });
    expect(((await officeActor(r, "licences.read", { chamber: "oik" })) as Response).status).toBe(401);
  });

  it("with SERVICE_TOKEN: the right token from a loopback Host is the system actor of the named chamber", async () => {
    const { officeActor } = await gate({ SERVICE_TOKEN: TOKEN });
    const actor = await officeActor(req("localhost:3000", { auth: `Bearer ${TOKEN}` }), "licences.direct", { chamber: "omk" });
    expect(actor).toMatchObject({ kind: "system", role: "system", chamber: "omk", accountId: null });
    expect(await officeActor(req("127.0.0.1:3000", { auth: `Bearer ${TOKEN}`, path: "/api/issuer/licences?issuer=oik" }), null, { chamber: "oik" })).toMatchObject({ kind: "system", chamber: "oik" });
  });

  it("with SERVICE_TOKEN: a wrong token, a non-loopback Host or a missing chamber is refused", async () => {
    const { officeActor } = await gate({ SERVICE_TOKEN: TOKEN });
    const status = async (r: Request, chamber: string | null = "oik") => ((await officeActor(r, "licences.read", { chamber })) as Response).status;
    expect(await status(req("localhost:3000", { auth: `Bearer ${TOKEN}x` }))).toBe(401);
    expect(await status(req("localhost:3000", { auth: `Bearer ${TOKEN.slice(1)}` }))).toBe(401);
    expect(await status(req("localhost:3000", { auth: `Bearer ${TOKEN}` }), null)).toBe(400);
    expect(await status(req("localhost:3000", { auth: `Bearer ${TOKEN}` }), "xyz")).toBe(400);
    expect(await status(req("evil.example:3000", { auth: `Bearer ${TOKEN}` }))).toBe(403);
  });

  it("with SERVICE_TOKEN on an app published beyond this machine: no system actor at all, even for Host: localhost", async () => {
    // Under `start:lan` a LAN client chooses its own Host header; the token path must not trust it.
    const { officeActor } = await gate({ SERVICE_TOKEN: TOKEN, PUBLIC_BASE_URL: "http://192.168.1.20:3000" });
    const status = async (host: string) => ((await officeActor(req(host, { auth: `Bearer ${TOKEN}` }), "licences.read", { chamber: "oik" })) as Response).status;
    expect(await status("localhost:3000")).toBe(401);
    expect(await status("127.0.0.1:3000")).toBe(401);
    expect(await status("192.168.1.20:3000")).toBe(401);
  });

  it("with SERVICE_TOKEN and PUBLIC_BASE_URL naming this machine: the token path still works from a loopback Host only", async () => {
    const { officeActor } = await gate({ SERVICE_TOKEN: TOKEN, PUBLIC_BASE_URL: "http://localhost:3000" });
    expect(await officeActor(req("localhost:3000", { auth: `Bearer ${TOKEN}` }), null, { chamber: "oik" })).toMatchObject({ kind: "system", chamber: "oik" });
    expect(((await officeActor(req("192.168.1.20:3000", { auth: `Bearer ${TOKEN}` }), null, { chamber: "oik" })) as Response).status).toBe(403);
  });

  it("with SERVICE_TOKEN: a route the system actor may not use (audit log, staff, pending) is 403 forbidden, not 400", async () => {
    const { officeActor } = await gate({ SERVICE_TOKEN: TOKEN });
    for (const permission of ["audit.read", "staff.manage", "pending.read"] as const) {
      for (const path of ["/api/issuer/x", "/api/issuer/x?issuer=oik"]) {
        const res = (await officeActor(req("localhost:3000", { auth: `Bearer ${TOKEN}`, path }), permission)) as Response;
        expect(res.status, `${permission} ${path}`).toBe(403);
        expect(await res.json()).toEqual({ error: "forbidden" });
      }
    }
    // A route the system actor may use still asks it to name the chamber.
    const res = (await officeActor(req("localhost:3000", { auth: `Bearer ${TOKEN}` }), "licences.read")) as Response;
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "invalid_input", fields: ["issuer"] });
  });

  it("a chamber named in the body is read only after the caller is known", async () => {
    const { officeActor } = await gate({ SERVICE_TOKEN: TOKEN });
    let read = 0;
    const chamber = async () => {
      read += 1;
      return "omk";
    };
    expect(((await officeActor(req("localhost:3000", { method: "POST" }), "licences.issue", { chamber })) as Response).status).toBe(401);
    expect(((await officeActor(req("localhost:3000", { method: "POST", auth: `Bearer ${TOKEN}x` }), "licences.issue", { chamber })) as Response).status).toBe(401);
    expect(read).toBe(0);
    expect(await officeActor(req("localhost:3000", { method: "POST", auth: `Bearer ${TOKEN}` }), "licences.issue", { chamber })).toMatchObject({ kind: "system", chamber: "omk" });
    expect(read).toBe(1);
  });

  it("a SERVICE_TOKEN shorter than 32 characters is a setup error, not a weak token", async () => {
    vi.resetModules();
    vi.stubEnv("SERVICE_TOKEN", "short");
    const { serverConfig, ConfigError } = await import("@/lib/config");
    expect(() => serverConfig()).toThrow(ConfigError);
  });
});
