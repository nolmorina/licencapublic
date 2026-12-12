/**
 * The single writer and the Registry client, with `fetch` replaced by a fake. No network.
 * Rule under test: one write at a time, the body is the JCS string itself, and no Registry error
 * text (stack traces) ever leaves the client.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { canonicalize } from "@/lib/registry/canonical";
import { createRegistryClient } from "@/lib/registry/client";
import { RegistryError } from "@/lib/registry/errors";
import { enqueueWrite, pendingWrites } from "@/lib/registry/queue";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const ID = `urn:tar:eip155.31337:${"ab".repeat(20)}`;

describe("enqueueWrite", () => {
  it("runs tasks strictly one at a time, in the order they were queued", async () => {
    let running = 0;
    let maxRunning = 0;
    const order: number[] = [];
    const tasks = Array.from({ length: 25 }, (_, i) => enqueueWrite(async () => {
      running += 1;
      maxRunning = Math.max(maxRunning, running);
      await sleep((i * 7) % 5); // uneven durations: a later task is often the faster one
      order.push(i);
      running -= 1;
      return i * 2;
    }));
    expect(pendingWrites()).toBe(25);
    const results = await Promise.all(tasks);
    expect(maxRunning).toBe(1);
    expect(order).toEqual(Array.from({ length: 25 }, (_, i) => i));
    expect(results).toEqual(order.map((i) => i * 2));
    await sleep(0);
    expect(pendingWrites()).toBe(0);
  });

  it("a failing task rejects for its caller only; the queue goes on, still one at a time", async () => {
    let running = 0;
    let maxRunning = 0;
    const task = (fail: boolean) => async () => {
      running += 1;
      maxRunning = Math.max(maxRunning, running);
      await sleep(2);
      running -= 1;
      if (fail) throw new Error("boom");
      return "ok";
    };
    const results = await Promise.allSettled([
      enqueueWrite(task(false)), enqueueWrite(task(true)), enqueueWrite(task(true)), enqueueWrite(task(false)),
      enqueueWrite(() => { throw new Error("sync throw"); }), enqueueWrite(task(false)),
    ]);
    expect(results.map((r) => r.status)).toEqual(["fulfilled", "rejected", "rejected", "fulfilled", "rejected", "fulfilled"]);
    expect(maxRunning).toBe(1);
    await sleep(0);
    expect(pendingWrites()).toBe(0);
  });

  it("a task queued from inside a running task waits its turn instead of deadlocking or overlapping", async () => {
    const order: string[] = [];
    let inner: Promise<void> | undefined;
    await enqueueWrite(async () => {
      order.push("outer start");
      inner = enqueueWrite(async () => { order.push("inner"); });
      await sleep(3);
      order.push("outer end");
    });
    await inner;
    expect(order).toEqual(["outer start", "outer end", "inner"]);
  });

  it("the queue is shared process-wide (a second import sees the same state)", async () => {
    vi.resetModules();
    const again = await import("@/lib/registry/queue");
    let running = 0;
    let maxRunning = 0;
    const task = async () => {
      running += 1;
      maxRunning = Math.max(maxRunning, running);
      await sleep(3);
      running -= 1;
    };
    await Promise.all([enqueueWrite(task), again.enqueueWrite(task), enqueueWrite(task), again.enqueueWrite(task)]);
    expect(maxRunning).toBe(1);
  });
});

describe("Registry client", () => {
  afterEach(() => vi.unstubAllGlobals());

  interface Call { url: string; method: string; body: unknown }
  function stubFetch(answer: (call: Call) => Response | Promise<Response>) {
    const calls: Call[] = [];
    vi.stubGlobal("fetch", async (url: string | URL, init?: RequestInit) => {
      const call = { url: String(url), method: init?.method ?? "GET", body: init?.body };
      calls.push(call);
      return answer(call);
    });
    return calls;
  }
  const tar = (data: unknown, version = 1, id = ID) =>
    Response.json({ id, receipt: "r", data, checksum: "0xABC", version, _sdHashes: null }, { status: 201 });
  /** What Node's fetch (undici) throws when nothing listens: the request was never sent. */
  const refused = () => new TypeError("fetch failed", { cause: Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:1"), { code: "ECONNREFUSED" }) });
  const failureOf = async (p: Promise<unknown>) => {
    try {
      await p;
    } catch (err) {
      expect(err).toBeInstanceOf(RegistryError);
      return err as RegistryError;
    }
    throw new Error("expected a RegistryError");
  };

  it("create and update send the JCS string itself as the body", async () => {
    const payload = { z: 1, a: "Arbër Çollaku", m: { y: [3, 1], b: 1.0 } };
    const calls = stubFetch(() => tar(payload));
    const client = createRegistryClient("http://registry.test/");
    await client.create(payload);
    await client.update(ID, payload);
    expect(calls.map((c) => [c.method, c.url])).toEqual([
      ["POST", "http://registry.test/api/v1/TAR"],
      ["PUT", `http://registry.test/api/v1/TAR/${ID}`],
    ]);
    for (const c of calls) {
      expect(typeof c.body).toBe("string");
      expect(c.body).toBe(canonicalize(payload));
      expect(c.body).toBe('{"a":"Arbër Çollaku","m":{"b":1,"y":[3,1]},"z":1}');
    }
  });

  it("writes fired together reach the Registry one after another, never overlapping", async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    stubFetch(async () => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await sleep(4);
      inFlight -= 1;
      return tar({});
    });
    const client = createRegistryClient("http://registry.test");
    const other = createRegistryClient("http://registry.test"); // a second client shares the queue
    await Promise.all([client.create({ n: 1 }), other.update(ID, { n: 2 }), client.create({ n: 3 }), other.create({ n: 4 }), client.update(ID, { n: 5 })]);
    expect(maxInFlight).toBe(1);
  });

  it("a failed write does not stop the next one", async () => {
    let n = 0;
    stubFetch(() => { n += 1; return n === 1 ? new Response("boom", { status: 500 }) : tar({}); });
    const client = createRegistryClient("http://registry.test");
    const [a, b] = await Promise.allSettled([client.create({}), client.create({})]);
    expect(a.status).toBe("rejected");
    expect(b.status).toBe("fulfilled");
  });

  it("maps failures to codes and never passes the Registry's text on", async () => {
    const trace = "System.Exception: Contract deployment failed, please check that there are enough funds in the wallet\n   at DCAP.Web.Secret.Stack()";
    const client = createRegistryClient("http://registry.test");

    stubFetch(() => new Response(trace, { status: 500 }));
    const deploy = await failureOf(client.create({}));
    expect(deploy.failure).toBe("deployment_failed");
    expect(deploy.message).not.toMatch(/Stack|System\.Exception|DCAP\.Web/);

    stubFetch(() => new Response("Nethereum.JsonRpc.Client.RpcResponseException: invalid string length: eth_estimateGas\n at X", { status: 500 }));
    const update = await failureOf(client.update(ID, {}));
    expect(update.failure).toBe("update_failed");
    expect(update.message).not.toMatch(/Nethereum|eth_estimateGas/);

    stubFetch(() => new Response("<html>secret</html>", { status: 500 }));
    expect((await failureOf(client.create({}))).failure).toBe("unexpected");
    expect((await failureOf(client.read(ID))).message).not.toMatch(/secret/);

    stubFetch(() => new Response("{}", { status: 404 }));
    expect((await failureOf(client.read(ID))).failure).toBe("not_found");
    expect((await failureOf(client.update(ID, {}))).failure).toBe("not_found");

    stubFetch(() => new Response('"VersionIsNotANumber"', { status: 400 }));
    expect((await failureOf(client.readVersion(ID, 1))).failure).toBe("rejected");

    stubFetch(() => { throw refused(); });
    expect((await failureOf(client.read(ID))).failure).toBe("registry_unreachable");
    expect((await failureOf(client.create({}))).failure).toBe("registry_unreachable");
    expect(await client.ping()).toBe(false);
  });

  it("a 500 with an empty body on a create (the Registry in Production hides the reason) is a failed deployment", async () => {
    const client = createRegistryClient("http://registry.test");
    stubFetch(() => new Response("", { status: 500 }));
    expect((await failureOf(client.create({}))).failure).toBe("deployment_failed");
    expect((await failureOf(client.update(ID, {}))).failure).toBe("update_failed");
    expect((await failureOf(client.read(ID))).failure).toBe("unexpected");
  });

  describe("a write that times out keeps the Registry's queue until it is seen, or a bounded time passes", () => {
    const timings = { writeTimeoutMs: 30, settleMs: 400, settlePollMs: 10 };
    /** A Registry whose writes never answer (they run on in the background) and whose find shows `stored`. */
    function slowRegistry(stored: () => unknown[]) {
      const log: string[] = [];
      vi.stubGlobal("fetch", async (url: string | URL, init?: RequestInit) => {
        const u = String(url);
        const method = init?.method ?? "GET";
        if (u.endsWith("/find")) {
          log.push("find");
          const list = stored();
          return list.length ? Response.json(list) : new Response("{}", { status: 404 });
        }
        log.push(`${method} start`);
        if (method === "POST" && JSON.parse(String(init?.body)).fast) return tar({ fast: true });
        await new Promise((_r, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal?.reason)));
        throw new Error("unreachable");
      });
      return log;
    }

    it("an update seen in the store afterwards is returned as done; the next write waited for it", async () => {
      const payload = { n: 2 };
      let landed = false;
      const log = slowRegistry(() => (landed ? [{ id: ID, receipt: "r2", data: payload, checksum: "0xABC", version: 2 }] : []));
      const client = createRegistryClient("http://slow.test", timings);
      setTimeout(() => { landed = true; }, 120);
      const [updated, next] = await Promise.all([client.update(ID, payload), client.create({ fast: true })]);
      expect(updated.version).toBe(2);
      expect(next.data).toEqual({ fast: true });
      // The next write started only after the timed-out one was seen.
      expect(log.indexOf("POST start")).toBeGreaterThan(log.lastIndexOf("find"));
    });

    it("a create never seen: write_timeout, after holding the queue for the settle time", async () => {
      const log = slowRegistry(() => []);
      const client = createRegistryClient("http://slow2.test", timings);
      const started = Date.now();
      const [created, next] = await Promise.allSettled([client.create({ n: 1 }), client.create({ fast: true })]);
      expect(created.status).toBe("rejected");
      expect(((created as PromiseRejectedResult).reason as RegistryError).failure).toBe("write_timeout");
      expect(next.status).toBe("fulfilled");
      expect(Date.now() - started).toBeGreaterThanOrEqual(timings.writeTimeoutMs + timings.settleMs - 20);
      expect(log.filter((l) => l === "POST start")).toHaveLength(2);
      expect(log.indexOf("POST start", 1)).toBeGreaterThan(log.lastIndexOf("find"));
    });

    it("a create seen afterwards: still reported as write_timeout (it cannot be told from an older copy), queue released early", async () => {
      const payload = { n: 3 };
      let landed = false;
      slowRegistry(() => (landed ? [{ id: ID, receipt: "r", data: payload, checksum: "0xABC", version: 1 }] : []));
      const client = createRegistryClient("http://slow3.test", timings);
      setTimeout(() => { landed = true; }, 60);
      const started = Date.now();
      const failure = await failureOf(client.create(payload));
      expect(failure.failure).toBe("write_timeout");
      expect(Date.now() - started).toBeLessThan(timings.writeTimeoutMs + timings.settleMs);
    });

    it("a connection reset or closed AFTER the write was sent holds the queue like a timeout (rule 1)", async () => {
      const resets = [
        () => new TypeError("fetch failed", { cause: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }) }),
        () => new TypeError("fetch failed", { cause: Object.assign(new Error("other side closed"), { code: "UND_ERR_SOCKET" }) }),
        () => new TypeError("fetch failed"), // no code at all: nothing proves it was not sent
      ];
      for (const [i, reset] of resets.entries()) {
        const log: string[] = [];
        let landed = false;
        const payload = { n: 40 + i };
        vi.stubGlobal("fetch", async (url: string | URL, init?: RequestInit) => {
          const u = String(url);
          if (u.endsWith("/find")) {
            log.push("find");
            return landed ? Response.json([{ id: ID, receipt: "r", data: payload, checksum: "0xABC", version: 2 }]) : new Response("{}", { status: 404 });
          }
          log.push(`${init?.method} start`);
          if (init?.method === "POST") return tar({ fast: true });
          setTimeout(() => { landed = true; }, 50); // the Registry finishes the write after the socket broke
          throw reset();
        });
        const client = createRegistryClient(`http://reset${i}.test`, timings);
        const [updated, next] = await Promise.all([client.update(ID, payload), client.create({ fast: true })]);
        expect(updated.version).toBe(2);
        expect(next.data).toEqual({ fast: true });
        expect(log.indexOf("POST start")).toBeGreaterThan(log.lastIndexOf("find"));
      }
    });

    it("a Registry that refuses the connection is still 'unreachable', not a timeout", async () => {
      stubFetch(() => { throw refused(); });
      const client = createRegistryClient("http://down.test", timings);
      expect((await failureOf(client.update(ID, {}))).failure).toBe("registry_unreachable");
    });
  });

  it("a 200 answer that is not a TAR is refused (HTML, an error object, a TAR without version, a non-TAR id)", async () => {
    const client = createRegistryClient("http://registry.test");
    const bodies = ["<html>", "null", "[]", '{"error":"x"}', JSON.stringify({ id: ID, data: {}, checksum: "0x" }), JSON.stringify({ id: "x", data: {}, checksum: "0x", version: 1 }), JSON.stringify({ id: ID, checksum: "0x", version: 1 }), JSON.stringify({ id: ID, data: {}, checksum: "0x", version: "1" })];
    for (const body of bodies) {
      stubFetch(() => new Response(body, { status: 200 }));
      expect((await failureOf(client.read(ID))).failure, body).toBe("unexpected");
    }
  });

  it("a read tries the id exactly as given first, then the other spellings, only on 404", async () => {
    const upper = `urn:tar:eip155.31337:0x${"AB".repeat(20)}`;
    const calls = stubFetch((c) => (c.url.endsWith(`/${ID}`) ? tar({ ok: true }) : new Response("{}", { status: 404 })));
    const client = createRegistryClient("http://registry.test");
    expect((await client.read(upper)).id).toBe(ID);
    expect(calls.map((c) => c.url.split("/TAR/")[1])).toEqual([upper, ID]);

    const versionCalls = stubFetch(() => new Response("{}", { status: 404 }));
    await failureOf(client.readVersion(ID, 3));
    expect(versionCalls.map((c) => c.url.split("/TAR/")[1])).toEqual([`version/${ID}:3`, `version/urn:tar:eip155.31337:0x${"ab".repeat(20)}:3`]);

    const errorCalls = stubFetch(() => new Response("x", { status: 500 }));
    await failureOf(client.read(ID));
    expect(errorCalls).toHaveLength(1); // a 500 is not retried under another spelling
  });

  it("reads refuse an id that is not a TAR id before any request is made (no path tricks reach the Registry)", async () => {
    const calls = stubFetch(() => tar({}));
    const client = createRegistryClient("http://registry.test");
    for (const id of [`${ID}/../../swagger`, "../find", `${ID}?x=1`, `${ID}:1`, ""]) {
      await expect(client.read(id)).rejects.toThrow();
      await expect(client.readVersion(id, 1)).rejects.toThrow();
      await expect(client.readRaw(id, 1)).rejects.toThrow();
    }
    expect(calls).toEqual([]);
  });

  it("an answer over 1 MB for one record is refused as unexpected, declared or streamed", async () => {
    const client = createRegistryClient("http://registry.test");
    const big = JSON.stringify({ id: ID, receipt: "r", data: { x: "a".repeat(1_100_000) }, checksum: "0xABC", version: 1 });
    stubFetch(() => new Response(big, { status: 200, headers: { "Content-Length": String(big.length) } }));
    expect((await failureOf(client.read(ID))).failure).toBe("unexpected");
    stubFetch(() => new Response(new Blob([big]).stream(), { status: 200 })); // no Content-Length
    expect((await failureOf(client.read(ID))).failure).toBe("unexpected");
    expect((await failureOf(client.readRaw(ID, 1))).failure).toBe("unexpected");
    stubFetch(() => tar({ x: "a".repeat(10_000) }, 1));
    expect((await client.read(ID)).data).toEqual({ x: "a".repeat(10_000) });
  });

  it("find: 404 means none; entries that are not TARs are dropped; a non-list is refused", async () => {
    const client = createRegistryClient("http://registry.test");
    stubFetch(() => new Response("{}", { status: 404 }));
    expect(await client.find({ "data.@context": ID })).toEqual([]);
    stubFetch(() => Response.json([{ id: ID, data: {}, checksum: "0x1", version: 1 }, { junk: true }, null, "x"]));
    expect(await client.find({ "data.@context": ID })).toHaveLength(1);
    stubFetch(() => Response.json({ not: "a list" }));
    expect((await failureOf(client.find({}))).failure).toBe("unexpected");
  });
});
