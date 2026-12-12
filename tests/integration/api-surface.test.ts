/**
 * The app's HTTP surface under hostile input. Every request here must be REFUSED, so nothing is
 * written when the app behaves; reads are free. Office requests (/api/issuer/*) go as the system
 * actor with SERVICE_TOKEN and name the chamber, so they reach the checks behind the door; the door
 * itself (no token, wrong token, no chamber, another chamber, foreign Host or Origin, routes the
 * system actor may not use) has its own block below.
 */
import { beforeAll, describe, expect, it } from "vitest";
import type { LicenceSummary, PublicConfig } from "@/lib/api-types";
import { parseTarId } from "@/lib/registry/tar-id";
import { officeHeaders } from "../helpers/office";
import { APP, chain, forChamber, freshNumber, listLicences, nurses, post, postAnonymous, requestWithHost, rpc, stack } from "./stack";

const env = await stack("api-surface.test.ts");
const RELAY = `${APP}/api/rpc`;

const raw = (path: string, init?: RequestInit) => fetch(`${APP}${path}`, { cache: "no-store", ...init });
const postRaw = (path: string, body: string, headers: Record<string, string> = { "Content-Type": "application/json" }) =>
  raw(path, { method: "POST", headers, body });
/** A raw POST to the office API as the system actor. */
const postOffice = (path: string, body: string) => postRaw(path, body, officeHeaders({ "Content-Type": "application/json" }));
/** A well-formed TAR id with no record behind it: what an unauthorised write is aimed at, so a broken door still writes nothing. */
const nobody = (chainId: number) => `urn:tar:eip155.${chainId}:${"0".repeat(39)}1`;

describe.skipIf(!env.up)("live: API surface", () => {
  const config = env.config as PublicConfig;
  let licences: LicenceSummary[] = [];
  let sample: LicenceSummary;

  beforeAll(async () => {
    licences = await listLicences();
    // A nursing licence: several tests below name the nurses' wallet and profile.
    sample = licences.find((l) => l.issuer === "oik" && !l.withdrawal) as LicenceSummary;
    expect(sample).toBeDefined();
  });

  describe("/api/rpc: a relay for the verifiers' exact read calls and nothing else", () => {
    const refused: [string, unknown[]][] = [
      ["eth_sendTransaction", [{ from: "0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266", to: "0x70997970c51812dc3a010c7e01a8b1f8d7b3c9a5", value: "0x1" }]],
      ["eth_sendRawTransaction", ["0x00"]],
      ["eth_sign", ["0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266", "0x00"]],
      ["personal_sign", ["0x00", "0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266"]],
      ["eth_signTypedData_v4", []],
      ["eth_accounts", []],
      ["eth_getBalance", ["0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266", "latest"]],
      ["eth_getLogs", [{}]],
      ["eth_getStorageAt", ["0x0000000000000000000000000000000000000000", "0x0", "latest"]],
      ["eth_estimateGas", [{}]],
      ["eth_newFilter", [{}]],
      ["eth_subscribe", ["newHeads"]],
      ["evm_mine", []],
      ["evm_increaseTime", [86400 * 3650]],
      ["evm_setNextBlockTimestamp", [4102444800]],
      ["evm_snapshot", []],
      ["evm_revert", ["0x0"]],
      ["anvil_mine", ["0x1"]],
      ["anvil_setBalance", ["0x70997970c51812dc3a010c7e01a8b1f8d7b3c9a5", "0xffff"]],
      ["anvil_setCode", ["0x0000000000000000000000000000000000000001", "0x00"]],
      ["anvil_setStorageAt", ["0x0000000000000000000000000000000000000001", "0x0", "0x0"]],
      ["anvil_impersonateAccount", ["0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266"]],
      ["anvil_reset", []],
      ["anvil_dumpState", []],
      ["anvil_loadState", ["0x"]],
      ["anvil_nodeInfo", []],
      ["hardhat_setStorageAt", []],
      ["debug_traceCall", [{}]],
      ["admin_nodeInfo", []],
      ["web3_clientVersion", []],
      ["net_version", []],
      ["ETH_CALL", [{}]],
      ["eth_call ", [{}]],
      [" eth_call", [{}]],
      ["eth_call\u0000", [{}]],
      ["eth_call\nevm_mine", []],
      ["eth_chainid", []],
      ["", []],
      ["__proto__", []],
      ["constructor", []],
      ["toString", []],
    ];

    it("refuses every state-changing, signing, account or node-control method, and the chain does not move", async () => {
      const before = await rpc("eth_blockNumber");
      for (const [method, params] of refused) {
        const res = await postRaw("/api/rpc", JSON.stringify({ jsonrpc: "2.0", id: 7, method, params }));
        const body = (await res.json()) as { result?: unknown; error?: unknown };
        expect(body.result, `${JSON.stringify(method)} must not return a result`).toBeUndefined();
        expect(body.error, JSON.stringify(method)).toBeDefined();
      }
      const after = await rpc("eth_blockNumber");
      // Other agents may legitimately write through the app while this runs, so the block number may
      // grow; what must hold is that no method above returned a result. If nobody else wrote, it is equal.
      expect(Number(after.result)).toBeGreaterThanOrEqual(Number(before.result));
    });

    it("refuses batch arrays, also a batch that hides a write behind an allowed read", async () => {
      const batches = [
        [{ jsonrpc: "2.0", id: 1, method: "eth_chainId" }],
        [{ jsonrpc: "2.0", id: 1, method: "eth_chainId" }, { jsonrpc: "2.0", id: 2, method: "evm_mine" }],
        [],
      ];
      for (const batch of batches) {
        const res = await postRaw("/api/rpc", JSON.stringify(batch));
        expect(res.status).toBe(400);
        expect(await res.json()).toEqual({ error: "invalid_input" });
      }
    });

    it("refuses malformed calls: not JSON, wrong version, method not a string, params not an array, duplicate method keys", async () => {
      const bodies = [
        "", "not json", "null", "1", '"eth_chainId"', "{}",
        '{"jsonrpc":"1.0","id":1,"method":"eth_chainId"}',
        '{"id":1,"method":"eth_chainId"}',
        '{"jsonrpc":"2.0","id":1,"method":["eth_chainId"]}',
        '{"jsonrpc":"2.0","id":1,"method":{"toString":"eth_chainId"}}',
        '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":{"0":"x"}}',
        '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":"x"}',
      ];
      for (const body of bodies) {
        const res = await postRaw("/api/rpc", body);
        expect(res.status, body).toBe(400);
      }
      // Two "method" keys: whatever the parser keeps, a refused method must not get through.
      for (const body of ['{"jsonrpc":"2.0","id":1,"method":"eth_chainId","method":"evm_mine","params":[]}', '{"jsonrpc":"2.0","id":1,"method":"evm_mine","method":"eth_chainId","params":[]}']) {
        const res = await postRaw("/api/rpc", body);
        const answer = (await res.json()) as { result?: unknown; error?: unknown };
        if (answer.result !== undefined) expect(answer.result).toBe(`0x${config.chainId.toString(16)}`); // it was treated as eth_chainId
      }
    });

    it("refuses an oversized body", async () => {
      const big = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_call", params: [{ to: parseTarId(sample.id).contract, data: `0x${"00".repeat(5_000)}` }, "latest"] });
      const res = await postRaw("/api/rpc", big);
      expect(res.status).toBe(413);
      const huge = await postRaw("/api/rpc", JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: ["x".repeat(2_000_000)] }));
      expect(huge.status).toBe(413);
    });

    it("answers GET, PUT and DELETE with an error, not with data", async () => {
      for (const method of ["GET", "PUT", "DELETE", "PATCH"]) {
        const res = await raw("/api/rpc", { method });
        expect(res.status, method).toBe(405);
      }
    });

    it("the allow-list is the five documented read methods and nothing else", async () => {
      // Anything else that gets a result here is surface the verifier does not need.
      const probes: [string, unknown[]][] = [
        ["eth_getBalance", [nurses(config).wallet, "latest"]],
        ["eth_gasPrice", []], ["eth_getBlockByNumber", ["latest", false]], ["eth_getTransactionReceipt", [`0x${"00".repeat(32)}`]],
        ["eth_feeHistory", ["0x1", "latest", []]], ["eth_maxPriorityFeePerGas", []], ["eth_syncing", []], ["eth_getProof", [nurses(config).wallet, [], "latest"]],
      ];
      const answered: string[] = [];
      for (const [method, params] of probes) if ((await rpc(method, params, RELAY)).error === undefined) answered.push(method);
      expect(answered).toEqual([]);
    });

    it("lets the read methods through and gives the node's answer", async () => {
      expect((await rpc("eth_chainId", [], RELAY)).result).toBe(`0x${config.chainId.toString(16)}`);
      expect(typeof (await rpc("eth_blockNumber", [], RELAY)).result).toBe("string");
      const contract = parseTarId(sample.id).contract;
      expect(String((await rpc("eth_getCode", [contract, "latest"], RELAY)).result).length).toBeGreaterThan(2);
      const total = await rpc("eth_call", [{ to: contract, data: "0x0644f83a" }, "latest"], RELAY);
      expect(Number(total.result)).toBe((await chain.state(contract)).totalVersions);
    });

    it("eth_call through the relay cannot change state (calls sent as the owner are refused; plain calls are only simulated)", async () => {
      const contract = parseTarId(sample.id).contract;
      const before = (await chain.state(contract)).totalVersions;
      // Arbitrary calldata "from" the issuer's wallet: no verifier sends `from`, so the relay refuses it.
      for (const selector of ["b298e36b", "00000000", "4c9c2757", "f2fde38b"]) {
        const answer = await rpc("eth_call", [{ from: nurses(config).wallet, to: contract, data: `0x${selector}${"ab".repeat(32)}` }, "latest"], RELAY);
        expect(answer.error?.code).toBe(-32602);
        await rpc("eth_call", [{ to: contract, data: `0x${selector}${"ab".repeat(32)}` }, "latest"], RELAY); // a dry run at most
      }
      expect((await chain.state(contract)).totalVersions).toBe(before);
      expect((await chain.state(contract)).owner).toBe(nurses(config).wallet);
    });

    it("refuses a state override, a call without `to`, other keys and other block tags (-32602), so no caller runs its own bytecode on the node", async () => {
      const contract = parseTarId(sample.id).contract;
      // Bytecode that returns 32 bytes of 0x42: what a forged contract would answer if the override were applied.
      const code = "0x7f4242424242424242424242424242424242424242424242424242424242424242" + "60005260206000f3";
      const probes: unknown[][] = [
        [{ to: contract, data: "0x0644f83a" }, "latest", { [contract]: { code } }],
        [{ to: contract, data: "0x0644f83a" }, "latest", {}, { time: "0x1" }],
        [{ data: code }, "latest"],
        [{ to: contract, data: "0x0644f83a", gas: "0x1" }, "latest"],
        [{ to: contract, data: "0x0644f83a" }, "pending"],
        [{ to: contract, data: "0x0644f83a" }],
      ];
      for (const params of probes) {
        const answer = await rpc("eth_call", params, RELAY);
        expect(answer.result, JSON.stringify(params)).toBeUndefined();
        expect(answer.error?.code, JSON.stringify(params)).toBe(-32602);
      }
      for (const [method, params] of [["eth_getCode", [contract, "latest", "x"]], ["eth_getTransactionCount", [contract, "earliest"]], ["eth_chainId", ["x"]]] as const)
        expect((await rpc(method, [...params], RELAY)).error?.code, method).toBe(-32602);
    });

    it("refuses a foreign Host (DNS rebinding) and a write from another site's page", async () => {
      const call = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] });
      const foreign = await postRaw("/api/rpc", call, { "Content-Type": "application/json", Origin: "http://evil.example" });
      expect(foreign.status).toBe(403);
      expect(await foreign.json()).toEqual({ error: "forbidden" });
      expect((await postRaw("/api/rpc", call, { "Content-Type": "application/json", Origin: APP })).status).toBe(200);
    });
  });

  describe("/api/tar: ids and versions", () => {
    it("serves the record under either spelling of its id, and always answers with the Registry's own id", async () => {
      const hex = sample.id.split(":").pop()?.replace(/^0x/, "") as string;
      const prefix = `urn:tar:eip155.${config.chainId}:`;
      for (const id of [`${prefix}${hex}`, `${prefix}0x${hex}`, `${prefix}${hex.toUpperCase()}`, `${prefix}0x${hex.toUpperCase()}`]) {
        const res = await raw(`/api/tar/${encodeURIComponent(id)}`);
        expect(res.status, id).toBe(200);
        expect(((await res.json()) as { id: string }).id).toBe(sample.id);
        expect(res.headers.get("cache-control")).toContain("no-store");
      }
    });

    it("answers 404 for garbage ids, trailing text, another chain, and path tricks; never 500, never another resource", async () => {
      const id = sample.id;
      const paths = [
        "/api/tar/x", "/api/tar/%20", `/api/tar/${id}%0A`, `/api/tar/${id}%20`, `/api/tar/${id}%00`, `/api/tar/${id}:1`,
        `/api/tar/${encodeURIComponent(`${id}/../../find`)}`, `/api/tar/${encodeURIComponent(`${id}/../../../../swagger/index.html`)}`,
        `/api/tar/${encodeURIComponent(`version/raw/${id}:1`)}`, `/api/tar/${encodeURIComponent(`../${id}`)}`,
        `/api/tar/${encodeURIComponent(`${id}?x=1`)}`, `/api/tar/${encodeURIComponent(`${id}#x`)}`,
        `/api/tar/${id.replace(`eip155.${config.chainId}`, "eip155.1")}`,
        `/api/tar/urn:tar:eip155.${config.chainId}:${"0".repeat(40)}`,
        `/api/tar/${id}/versions/0`, `/api/tar/${id}/versions/-1`, `/api/tar/${id}/versions/1.5`, `/api/tar/${id}/versions/abc`,
        `/api/tar/${id}/versions/999999`, `/api/tar/${id}/versions/100001`, `/api/tar/${id}/versions/${sample.version + 1}`,
        `/api/tar/${id}/versions/NaN`, `/api/tar/${id}/versions/Infinity`, `/api/tar/${id}/versions/${encodeURIComponent("1/../2")}`,
        `/api/tar/${id}/versions/${encodeURIComponent("1:2")}`,
      ];
      for (const path of paths) {
        const res = await raw(path);
        expect(res.status, path).toBe(404);
      }
    });

    it("a malformed percent-escape in the id is a client error, not HTTP 500 (was a 500 on 2026-11-24, since fixed)", async () => {
      // Regression: the route used to call decodeURIComponent on a parameter Next had already
      // decoded; "%25zz" arrived as "%zz" and the URIError surfaced as HTTP 500.
      for (const path of ["/api/tar/%25zz", "/api/tar/%25zz/versions/1", "/api/tar/%25"]) {
        const res = await raw(path);
        expect(res.status, path).toBeGreaterThanOrEqual(400);
        expect(res.status, path).toBeLessThan(500);
      }
    });

    it("the same malformed escape on the issuer's event route is not HTTP 500", async () => {
      const res = await postOffice("/api/issuer/licences/%25zz/events?issuer=oik", JSON.stringify({ type: "reinstated" }));
      expect(res.status).toBeGreaterThanOrEqual(400);
      expect(res.status).toBeLessThan(500);
    });

    it("error bodies carry a code only: no stack trace, no Registry text, no file paths", async () => {
      for (const path of ["/api/tar/x", `/api/tar/urn:tar:eip155.${config.chainId}:${"0".repeat(40)}`, "/api/register?number=x", `/api/tar/${sample.id}/versions/99999`]) {
        const text = await (await raw(path)).text();
        expect(text, path).not.toMatch(/\bat\s+\S+\s+\(|node_modules|System\.|Exception|\/Users\/|traceId/);
        expect(Object.keys(JSON.parse(text) as object).every((k) => k === "error" || k === "fields")).toBe(true);
      }
    });
  });

  describe("/api/register: licence number lookup", () => {
    it("finds a licence by its number, case-insensitively and with surrounding spaces, and returns only the id", async () => {
      for (const number of [sample.data.licenceNumber, sample.data.licenceNumber.toLowerCase(), ` ${sample.data.licenceNumber} `]) {
        const res = await raw(`/api/register?number=${encodeURIComponent(number)}`);
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ id: sample.id });
      }
    });

    it("refuses anything that is not a licence number with 400", async () => {
      const bad = ["", "x", "OIK-1", "OIK-1234567", "OIK-12345a", "700001", "OIK-", "*", "%", "OIK-%", "OIK-......", "OIK-70000\n1", "' OR 1=1 --", '{"$ne":null}',
        sample.id, nurses(config).profileId as string, "NursingLicence", "active", "OIK-１２３４５６", "OIK-100004,OIK-100003", "a".repeat(2_000)];
      for (const number of bad) {
        const res = await raw(`/api/register?number=${encodeURIComponent(number)}`);
        expect(res.status, number.slice(0, 40)).toBe(400);
        expect(await res.json()).toEqual({ error: "invalid_input", fields: ["number"] });
      }
      expect((await raw("/api/register")).status).toBe(400);
      expect((await raw("/api/register?numbers=OIK-100004")).status).toBe(400);
    });

    it("answers 404 for a well-formed number nobody holds", async () => {
      const res = await raw(`/api/register?number=${await freshNumber()}`);
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: "not_found" });
    });

    it("a repeated parameter uses one value and cannot smuggle a second", async () => {
      const res = await raw(`/api/register?number=${sample.data.licenceNumber}&number=x`);
      expect([200, 400]).toContain(res.status);
      if (res.status === 200) expect(await res.json()).toEqual({ id: sample.id });
    });
  });

  describe("issuing with invalid or hostile input is refused before anything is written", () => {
    const good = async () => ({ issuer: "oik", licenceNumber: await freshNumber(), holderName: "Testuese Refuzimi", profession: "nurse", validFrom: "2026-01-01", validUntil: "2031-12-31" });
    const notIssued = async (licenceNumber: string) => expect((await raw(`/api/register?number=${licenceNumber}`)).status).toBe(404);

    const hostile: [string, (g: Record<string, unknown>) => unknown][] = [
      ["HTML in the name", (g) => ({ ...g, holderName: "<script>alert(1)</script>" })],
      ["an event handler in the name", (g) => ({ ...g, holderName: 'Ana" onload="alert(1)' })],
      ["a very long name (10 000 characters)", (g) => ({ ...g, holderName: "A".repeat(10_000) })],
      ["a name of 81 characters", (g) => ({ ...g, holderName: "A".repeat(81) })],
      ["a name with a newline", (g) => ({ ...g, holderName: "Ana\nKrasniqi" })],
      ["a name with a right-to-left override", (g) => ({ ...g, holderName: "Ana ‮iqinsarK" })],
      ["a name that is an object", (g) => ({ ...g, holderName: { toString: "Ana" } })],
      ["an extra field: status", (g) => ({ ...g, status: "active" })],
      ["an extra field: @context", (g) => ({ ...g, "@context": "urn:tar:eip155.1:" + "0".repeat(40) })],
      ["an extra field: event", (g) => ({ ...g, event: { type: "issued", date: "2000-01-01T00:00:00Z" } })],
      ["an extra field: id", (g) => ({ ...g, id: "x" })],
      ["a missing field", (g) => ({ issuer: g.issuer, licenceNumber: g.licenceNumber, holderName: g.holderName })],
      ["an unknown profession", (g) => ({ ...g, profession: "surgeon" })],
      ["validity that ends before it starts", (g) => ({ ...g, validFrom: "2031-01-01", validUntil: "2026-01-01" })],
      ["a date in another format", (g) => ({ ...g, validUntil: "31.12.2031" })],
      ["month 13", (g) => ({ ...g, validUntil: "2031-13-01" })],
      ["a number as licence number", (g) => ({ ...g, licenceNumber: 700001 })],
      ["a licence number with trailing text", (g) => ({ ...g, licenceNumber: `${g.licenceNumber as string}; x` })],
      ["an array", (g) => [g]],
      ["null", () => null],
      ["a string", () => "licence"],
    ];
    it.each(hostile)("refuses %s", async (_name, make) => {
      const g = await good();
      const s = await post("/api/issuer/licences", make(g));
      expect(s.status).toBe(400);
      expect(s.refused?.error).toBe("invalid_input");
      expect(s.lines).toEqual([]);
      await notIssued(g.licenceNumber);
    });

    it("refuses a body that is not JSON, an empty body, and a __proto__ key", async () => {
      const g = await good();
      for (const body of ["", "not json", "{", JSON.stringify(g).slice(0, -1), JSON.stringify(g).replace(/^\{/, '{"__proto__":{"status":"revoked"},')]) {
        const res = await postOffice("/api/issuer/licences", body);
        expect(res.status, body.slice(0, 30)).toBe(400);
        expect(((await res.json()) as { error: string }).error).toBe("invalid_input");
      }
      await notIssued(g.licenceNumber);
    });

    it("refuses a write from another site's page (Origin header of another host)", async () => {
      const g = await good();
      for (const origin of ["http://evil.example", "https://localhost.evil.example", "http://localhost:3001"]) {
        const s = await post("/api/issuer/licences", g, { Origin: origin });
        expect(s.status, origin).toBe(403);
      }
      await notIssued(g.licenceNumber);
    });

    it("an opaque origin (`Origin: null`, e.g. a sandboxed iframe or a file:// page) is refused cleanly, not with HTTP 500 (was a 500 on 2026-11-24, since fixed)", async () => {
      // Regression: the Origin check once did `new URL(origin)`, which throws for "null".
      const g = await good();
      const s = await post("/api/issuer/licences", g, { Origin: "null" });
      await notIssued(g.licenceNumber);
      expect(s.status).toBe(403);
    });

    it("the batch route refuses malformed batches and reports bad rows without issuing them", async () => {
      // Rows that name no chamber are refused at the door (the system actor must name one); rows that
      // name the nurses' chamber reach the batch's own shape checks.
      for (const body of [{}, { rows: [] }, { rows: "x" }, { rows: Array.from({ length: 26 }, () => ({ issuer: "oik" })) }, { rows: [{ issuer: "oik" }], extra: 1 }, []]) {
        const s = await post("/api/issuer/batch", body);
        expect(s.status, JSON.stringify(body).slice(0, 40)).toBe(400);
      }
      const g = await good();
      const s = await post<{ type: string; index?: number; error?: string; issued?: number; failed?: number }>("/api/issuer/batch", {
        rows: [{ ...g, holderName: "<b>x</b>" }, { ...g, status: "active" }, null, "x"],
      });
      expect(s.lines.filter((l) => l.type === "error").map((l) => l.error)).toEqual(["invalid_input", "invalid_input", "invalid_input", "invalid_input"]);
      expect(s.lines[s.lines.length - 1]).toEqual({ type: "finished", issued: 0, failed: 4 });
      await notIssued(g.licenceNumber);
    });

    it("a batch is one chamber: a row of the other chamber refuses the whole batch before anything is written", async () => {
      const g = await good();
      const doctor = { issuer: "omk", licenceNumber: await freshNumber("omk"), holderName: "Testuese Refuzimi", profession: "doctor", validFrom: "2026-01-01", validUntil: "2031-12-31" };
      const s = await post("/api/issuer/batch", { rows: [g, doctor] });
      expect(s.status).toBe(403);
      expect(s.refused?.error).toBe("forbidden");
      expect(s.lines).toEqual([]);
      await notIssued(g.licenceNumber);
      await notIssued(doctor.licenceNumber);
    });
  });

  describe("events with invalid or hostile input are refused before anything is written", () => {
    // Every licence used here is the nurses' (sample, their profile and root schema).
    const eventsPath = (id: string) => forChamber(`/api/issuer/licences/${encodeURIComponent(id)}/events`, "oik");

    it("an id that is not a TAR id: 404", async () => {
      for (const id of ["x", `${sample.id}:1`, `${sample.id}/../${nurses(config).profileId as string}`, sample.data.licenceNumber]) {
        const s = await post(eventsPath(id), { type: "reinstated" });
        expect(s.status, id).toBe(404);
      }
    });

    it("malformed events: 400, and the licence keeps its version", async () => {
      const before = (await chain.state(parseTarId(sample.id).contract)).totalVersions;
      const bad: unknown[] = [
        {}, null, [], { type: "issued" }, { type: "deleted" }, { type: "amended" }, { type: "renewed" }, { type: "renewed", validUntil: "never" },
        { type: "suspended" }, { type: "revoked" }, { type: "revoked", reason: "correction" }, { type: "reinstated", status: "active" },
        { type: "amended", holderName: "<i>x</i>" }, { type: "amended", holderName: "Ana Krasniqi", licenceNumber: "OIK-000000" },
        { type: "amended", holderName: "Ana Krasniqi", validUntil: "2099-01-01" }, { type: "renewed", validUntil: "2099-01-01", status: "active" },
      ];
      for (const body of bad) {
        const s = await post(eventsPath(sample.id), body);
        expect(s.status, JSON.stringify(body)).toBe(400);
        expect(s.refused?.error).toBe("invalid_input");
      }
      expect((await chain.state(parseTarId(sample.id).contract)).totalVersions).toBe(before);
    });

    it("a well-formed id with no record: an error line, nothing written", async () => {
      const s = await post(eventsPath(`urn:tar:eip155.${config.chainId}:${"0".repeat(39)}1`), { type: "revoked", reason: "administrative" });
      const last = s.lines[s.lines.length - 1] as { type: string; error?: string };
      expect(last).toEqual({ type: "error", error: "not_found" });
    });

    it("the profile and the root schema cannot be 'revoked' or amended as if they were licences", async () => {
      const profileId = nurses(config).profileId as string;
      const profile = (await (await raw(`/api/tar/${profileId}`)).json()) as { data: { "@context": [string, unknown] } };
      const rootId = profile.data["@context"][0];
      for (const id of [profileId, rootId]) {
        const contract = parseTarId(id).contract;
        const before = (await chain.state(contract)).totalVersions;
        for (const event of [{ type: "revoked", reason: "administrative" }, { type: "amended", holderName: "Ana Krasniqi" }, { type: "suspended", reason: "administrative" }]) {
          const s = await post(eventsPath(id), event);
          const last = s.lines[s.lines.length - 1] as { type: string; error?: string };
          expect(last).toEqual({ type: "error", error: "not_a_licence" });
          expect(s.lines.filter((l) => l.type === "step")).toEqual([]);
        }
        expect((await chain.state(contract)).totalVersions).toBe(before);
      }
    });
  });

  describe("the Chamber office door: a staff session or the service token, and the chamber named", () => {
    const office = (path: string) => `/api/issuer${path}`;
    const versions = async () => (await chain.state(parseTarId(sample.id).contract)).totalVersions;
    const unauthorised = async (res: Response) => {
      expect(res.status).toBe(401);
      expect(await res.json()).toEqual({ error: "unauthorised" });
    };

    it("no token and no session: 401 on every office read", async () => {
      for (const path of ["/licences?issuer=oik", "/licences", `/licences/${encodeURIComponent(sample.id)}?issuer=oik`, "/withdrawals?issuer=oik", "/pending", "/audit", "/staff"])
        await unauthorised(await raw(office(path)));
    });

    it("no token and no session: 401 on every office write, and nothing is written", async () => {
      const g = { issuer: "oik", licenceNumber: await freshNumber(), holderName: "Testuese Pa Token", profession: "nurse", validFrom: "2026-01-01", validUntil: "2031-12-31" };
      const before = await versions();
      const target = encodeURIComponent(nobody(config.chainId));
      const writes: [string, unknown][] = [
        ["/licences", g],
        ["/batch", { rows: [g] }],
        [`/licences/${encodeURIComponent(sample.id)}/events?issuer=oik`, { type: "renewed", validUntil: "2000-01-01" }],
        [`/licences/${target}/events?issuer=oik`, { type: "revoked", reason: "administrative" }],
        [`/licences/${target}/withdraw?issuer=oik`, { category: "court_order" }],
        [`/licences/${target}/holder-key?issuer=oik`, { publicKey: null }],
      ];
      for (const [path, body] of writes) {
        const s = await postAnonymous(office(path), body);
        expect(s.status, path).toBe(401);
        expect(s.refused, path).toEqual({ error: "unauthorised" });
      }
      expect((await raw(`/api/register?number=${g.licenceNumber}`)).status).toBe(404);
      expect(await versions()).toBe(before);
    });

    it("a wrong token, a short one, or another scheme: 401, never the system actor", async () => {
      const real = officeHeaders().Authorization;
      const wrong = ["Bearer " + "x".repeat(64), "Bearer short", `Bearer ${real.slice(7, -1)}`, `Bearer ${real.slice(7)}x`, real.replace("Bearer", "Basic"), "Bearer"];
      for (const authorization of wrong) {
        const res = await raw(office("/licences?issuer=oik"), { headers: { Authorization: authorization } });
        expect(res.status, authorization.slice(0, 12)).toBe(401);
      }
      const s = await postAnonymous(office(`/licences/${encodeURIComponent(nobody(config.chainId))}/events?issuer=oik`), { type: "revoked", reason: "administrative" }, { Authorization: wrong[0] });
      expect(s.status).toBe(401);
    });

    it("the token without a chamber: 400 invalid_input naming issuer", async () => {
      for (const path of ["/licences", "/withdrawals", `/licences/${encodeURIComponent(sample.id)}`]) {
        const res = await raw(office(path), { headers: officeHeaders() });
        expect(res.status, path).toBe(400);
        expect(await res.json()).toEqual({ error: "invalid_input", fields: ["issuer"] });
      }
      const before = await versions();
      const s = await post(office(`/licences/${encodeURIComponent(sample.id)}/events`), { type: "renewed", validUntil: "2000-01-01" });
      expect(s.status).toBe(400);
      expect(s.refused).toEqual({ error: "invalid_input", fields: ["issuer"] });
      const issued = await post(office("/licences"), { licenceNumber: await freshNumber(), holderName: "Testuese Pa Dhomë", profession: "nurse", validFrom: "2026-01-01", validUntil: "2031-12-31" });
      expect(issued.status).toBe(400);
      expect(issued.refused).toEqual({ error: "invalid_input", fields: ["issuer"] });
      expect(await versions()).toBe(before);
    });

    it("the token naming the other chamber: the nurses' licence is not found for the doctors' chamber, and nothing is written", async () => {
      const before = await versions();
      const res = await raw(office(`/licences/${encodeURIComponent(sample.id)}?issuer=omk`), { headers: officeHeaders() });
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: "not_found" });
      // An event that could never be applied anyway (a renewal to a past date), so a broken check still writes nothing.
      const s = await post(forChamber(office(`/licences/${encodeURIComponent(sample.id)}/events`), "omk"), { type: "renewed", validUntil: "2000-01-01" });
      expect(s.lines[s.lines.length - 1]).toEqual({ type: "error", error: "not_found" });
      expect(s.lines.filter((l) => l.type === "step")).toEqual([]);
      expect((await listLicences("omk")).some((l) => l.id === sample.id)).toBe(false);
      expect(await versions()).toBe(before);
    });

    it("the token from a foreign Host (DNS rebinding): 403, even with the right token", async () => {
      for (const host of ["evil.example", "localhost.evil.example", "127.0.0.1.nip.io:3000"]) {
        const read = await requestWithHost("GET", office("/licences?issuer=oik"), host, officeHeaders());
        expect(read.status, host).toBe(403);
        expect(JSON.parse(read.text), host).toEqual({ error: "forbidden" });
        const write = await requestWithHost("POST", office(`/licences/${encodeURIComponent(nobody(config.chainId))}/events?issuer=oik`), host,
          officeHeaders({ "Content-Type": "application/json" }), JSON.stringify({ type: "revoked", reason: "administrative" }));
        expect(write.status, host).toBe(403);
      }
    });

    it("the token on a write from another site's page (foreign Origin): 403", async () => {
      for (const origin of ["http://evil.example", "http://localhost:3001", "null"]) {
        const s = await post(forChamber(office(`/licences/${encodeURIComponent(nobody(config.chainId))}/events`), "oik"), { type: "revoked", reason: "administrative" }, { Origin: origin });
        expect(s.status, origin).toBe(403);
      }
    });

    it("the system actor may not make a holder letter: 403 forbidden", async () => {
      // Aimed at an id with no record, so a broken check would write nothing.
      for (const issuer of ["oik", "omk"] as const) {
        const s = await post(forChamber(office(`/licences/${encodeURIComponent(nobody(config.chainId))}/holder-key`), issuer), { publicKey: null });
        expect(s.status, issuer).toBe(403);
        expect(s.refused, issuer).toEqual({ error: "forbidden" });
      }
    });

    it("the system actor has no access to the audit log, the staff accounts or the pending actions", async () => {
      // These routes take the chamber from a staff session only, and the system actor's role has none
      // of their permissions: the guard refuses it as not allowed (403 forbidden), not as a request
      // that forgot to name a chamber (400).
      for (const path of ["/audit", "/audit?issuer=oik", "/staff", "/staff?issuer=oik", "/pending", "/pending?issuer=oik"]) {
        const res = await raw(office(path), { headers: officeHeaders() });
        expect(res.status, path).toBe(403);
        expect(await res.json(), path).toEqual({ error: "forbidden" });
      }
    });
  });

  describe("holder letter, public routes (read-only checks)", () => {
    const holderKey = (id: string) => `/api/tar/${encodeURIComponent(id)}/holder-key`;

    it("GET holder-key: a record or null for a licence, null for an id with no record, 404 for a non-id", async () => {
      const res = await raw(holderKey(sample.id));
      expect(res.status).toBe(200);
      const { record } = (await res.json()) as { record: { id: string; version: number; checksum: string; data: unknown } | null };
      if (record) {
        expect(typeof record.id).toBe("string");
        expect(record.version).toBeGreaterThanOrEqual(1);
        expect(typeof record.checksum).toBe("string");
      }
      const none = await raw(holderKey(nobody(config.chainId)));
      expect(none.status).toBe(200);
      expect(await none.json()).toEqual({ record: null });
      for (const id of ["x", `${sample.id}:1`]) expect((await raw(holderKey(id))).status, id).toBe(404);
    });

    it("POST handover: a malformed body is 400 invalid_input; a non-id is 404", async () => {
      // An id with no record behind it: even a body that got through could not touch a real licence.
      const path = `${holderKey(nobody(config.chainId))}/handover`;
      for (const body of ["", "not json", "null", "[]", "{}", '{"version":1}', JSON.stringify({ version: 1, publicKey: "x", signature: "y" }),
        JSON.stringify({ version: 1, publicKey: "x", signature: "y", extra: 1 })]) {
        const res = await postRaw(path, body);
        expect(res.status, body.slice(0, 40)).toBe(400);
        expect(await res.json()).toEqual({ error: "invalid_input" });
      }
      // Over the route's 1 KB cap: refused by size before it is parsed.
      const big = await postRaw(path, JSON.stringify({ pad: "x".repeat(2_000) }));
      expect(big.status).toBe(413);
      expect(await big.json()).toEqual({ error: "invalid_input" });
      const res = await postRaw("/api/tar/x/holder-key/handover", "{}");
      expect(res.status).toBe(404);
    });
  });
});
