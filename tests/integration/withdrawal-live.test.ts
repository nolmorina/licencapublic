/**
 * Withdrawal from public view, end to end against the running stack: a licence is issued and
 * changed through the app's Chamber office API (as the system actor, SERVICE_TOKEN, naming the
 * nurses' chamber), withdrawn directly (the system actor's path; people go through a proposal and a
 * second registrar), a notice registered in the chamber's own Registry through its queue, and then
 * every public path is asked about it. When Docker is reachable from
 * this process, the stored copies are erased with `scripts/erase.ts` and every path is asked again.
 */
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { beforeAll, describe, expect, it } from "vitest";
import type { LicenceSummary, OfficeRecord, PublicConfig, WithdrawalRecord } from "@/lib/api-types";
import { toCredentialFile } from "@/lib/licence/types";
import { WithdrawnRecordError, verifyHistory, verifyLicence } from "@/lib/licence/verify";
import { WITHDRAWAL_TYPE, isTombstone, withdrawalPayloadSchema } from "@/lib/licence/withdrawal";
import { parseTarId, sameTar } from "@/lib/registry/tar-id";
import {
  APP, REGISTRY, chain, fetchVersion, listLicences, liveDeps, mustFetchLatest, mustIssue, nurses, officeGet, recordEvent, stack, withdraw,
} from "./stack";

const env = await stack("withdrawal-live.test.ts");
const LONG = 600_000;
const run = promisify(execFile);
const ROOT = path.resolve(__dirname, "..", "..");

function dockerBinary(): string {
  const desktop = path.join(os.homedir(), ".docker", "bin", "docker");
  return process.env.DOCKER_BIN ?? (existsSync(desktop) ? desktop : "docker");
}

/** True when this process can reach the nurses' Registry container through docker compose. */
async function dockerReachable(): Promise<boolean> {
  try {
    const { stdout } = await run(dockerBinary(), ["compose", "--env-file", path.join(ROOT, ".env"), "-f", path.join(ROOT, "registry/docker-compose.yml"), "ps", "-q", "registry-api"], { cwd: ROOT });
    return stdout.trim() !== "";
  } catch {
    return false;
  }
}
const docker = env.up && existsSync(path.join(ROOT, ".env")) ? await dockerReachable() : false;
if (env.up && !docker) process.stderr.write("\n[SKIPPED] withdrawal-live.test.ts erasure part: docker compose is not reachable from the test process.\n\n");

async function erase(id: string) {
  return run(path.join(ROOT, "node_modules", ".bin", "tsx"), ["--env-file-if-exists=.env", "scripts/erase.ts", id], { cwd: ROOT, timeout: 120_000 });
}

const getJson = async <T>(url: string) => {
  const res = await fetch(url, { cache: "no-store" });
  return { status: res.status, body: (await res.json()) as T, text: "" };
};

describe.skipIf(!env.up)("live: withdrawing a licence from public view", () => {
  const config = env.config as PublicConfig;
  const deps = () => liveDeps(config);
  let id = "";
  let number = "";
  let name = "";
  let noticeId = "";
  let file: { version: number; data: unknown } | null = null;

  beforeAll(async () => {
    // A name no earlier run used, so "find no longer matches the name" is about THIS record only.
    const tag = Array.from({ length: 8 }, () => "abcdefghijklmnopqrstuvwxyz"[Math.floor(Math.random() * 26)]).join("");
    const issued = await mustIssue({ holderName: `Teuta Tërhiqet ${tag[0].toUpperCase()}${tag.slice(1)}` });
    id = issued.id;
    number = issued.input.licenceNumber;
    name = issued.input.holderName;
    const suspended = await recordEvent(id, { type: "suspended", reason: "administrative" });
    if (!suspended.ok) throw new Error(`suspending failed: ${suspended.error}`);
    const latest = await mustFetchLatest(id);
    file = { version: latest.version, data: latest.data };
  }, LONG);

  it("before: the licence is shown as recorded, and no notice exists", async () => {
    expect((await verifyLicence(id, deps())).verdict).toBe("suspended");
    const { body } = await getJson<{ notice: unknown }>(`${APP}/api/tar/${encodeURIComponent(id)}/withdrawal`);
    expect(body.notice).toBeNull();
  });

  it("the office withdraws it: the notice is anchored step by step and holds no personal data", async () => {
    const s = await withdraw(id, "privacy_authority_order", "oik");
    expect(s.status).toBe(200);
    expect(s.lines.flatMap((l) => (l.type === "step" ? [l.step.step] : []))).toEqual(["canonicalised", "hashed", "submitted", "registered", "confirmed"]);
    const last = s.lines[s.lines.length - 1];
    if (last.type !== "done") throw new Error(`expected done, got ${JSON.stringify(last)}`);
    noticeId = last.notice.id;
    const data = withdrawalPayloadSchema.parse(last.notice.data);
    expect(data).toMatchObject({ "@type": WITHDRAWAL_TYPE, licence: id, category: "privacy_authority_order", "@context": nurses(config).rootId });
    const text = JSON.stringify(last.notice.data);
    expect(text).not.toContain(number);
    expect(text).not.toContain(name);
    expect(await chain.checksum(parseTarId(noticeId).contract, 1)).toBe(last.notice.checksum);
    // Anchored by the nurses' wallet, like the licence.
    expect((await chain.state(parseTarId(noticeId).contract)).owner).toBe(nurses(config).wallet.toLowerCase());
  }, LONG);

  it("the browser's verification answers withdrawn, with nothing of the licence", async () => {
    const r = await verifyLicence(id, deps());
    expect(r.verdict).toBe("withdrawn");
    expect(r.licence).toBeNull();
    expect(r.latest).toBeNull();
    expect(r.trust.issuer).toBe("oik");
    expect(r.withdrawal?.noticeId).toBe(noticeId);
    expect(r.withdrawal?.proof.match).toBe(true);
  });

  it("a presented licence file of it is withdrawn too, and is not echoed back", async () => {
    const r = await verifyLicence(id, deps(), file!);
    expect(r.verdict).toBe("withdrawn");
    expect(r.presented).toBeNull();
    expect(r.licence).toBeNull();
    const old = toCredentialFile(id, 1, (await fetch(`${REGISTRY}/api/v1/TAR/version/${id}:1`).then((x) => x.json()) as { data: unknown }).data);
    expect((await verifyLicence(id, deps(), { version: old.version, data: old.data })).verdict).toBe("withdrawn");
  });

  it("the public TAR reads refuse it (410) and name only the notice", async () => {
    for (const url of [`${APP}/api/tar/${encodeURIComponent(id)}`, `${APP}/api/tar/${encodeURIComponent(id)}/versions/1`, `${APP}/api/tar/${encodeURIComponent(id)}/versions/2`]) {
      const res = await fetch(url, { cache: "no-store" });
      const text = await res.text();
      expect(res.status, url).toBe(410);
      expect(JSON.parse(text)).toMatchObject({ error: "withdrawn", withdrawn: { notice: noticeId, category: "privacy_authority_order" } });
      expect(text).not.toContain(number);
      expect(text).not.toContain(name);
    }
    await expect(fetchVersion(id, 1)).rejects.toBeInstanceOf(WithdrawnRecordError);
  });

  it("the history is not served", async () => {
    await expect(verifyHistory(id, chain, fetchVersion)).rejects.toBeInstanceOf(WithdrawnRecordError);
  });

  it("the number still finds the record, and says withdrawn; the short link leads to the withdrawn check", async () => {
    const res = await fetch(`${APP}/api/register?number=${number}`, { cache: "no-store" });
    const text = await res.text();
    expect(res.status).toBe(200);
    expect(JSON.parse(text)).toMatchObject({ id, withdrawn: { notice: noticeId } });
    expect(text).not.toContain(name);
    const short = await fetch(`${APP}/n/${number}`, { redirect: "manual" });
    expect(short.headers.get("location") ?? "").toContain(`/v/${id}`);
  });

  it("no change and no second notice can be recorded", async () => {
    const again = await withdraw(id, "court_order", "oik");
    expect(again.lines[again.lines.length - 1]).toMatchObject({ type: "error", error: "withdrawn" });
    const change = await recordEvent(id, { type: "reinstated" });
    expect(change).toEqual({ ok: false, error: "withdrawn" });
    expect((await chain.state(parseTarId(id).contract)).totalVersions).toBe(2);
  }, LONG);

  it("the office: the register marks it withdrawn, the record page has the notice and the erase state", async () => {
    const listed = (await listLicences("oik")).find((l: LicenceSummary) => l.id === id);
    expect(listed?.withdrawal).toMatchObject({ notice: noticeId });
    const { body } = await officeGet<{ record: OfficeRecord }>(`/api/issuer/licences/${encodeURIComponent(id)}?issuer=oik`);
    expect(body.record).toMatchObject({ issuer: "oik", erased: false, withdrawal: { notice: noticeId } });
    expect(body.record.licence?.data.licenceNumber).toBe(number);
    // The doctors' chamber does not see the nurses' record.
    expect(await officeGet(`/api/issuer/licences/${encodeURIComponent(id)}?issuer=omk`)).toEqual({ status: 404, body: { error: "not_found" } });
    const notices = await officeGet<{ withdrawals: WithdrawalRecord[] }>("/api/issuer/withdrawals?issuer=oik");
    expect(notices.body.withdrawals.find((w) => sameTar(w.licence, id))).toMatchObject({ notice: noticeId, erased: false });
    const doctors = await officeGet<{ withdrawals: WithdrawalRecord[] }>("/api/issuer/withdrawals?issuer=omk");
    expect(doctors.body.withdrawals.some((w) => sameTar(w.licence, id))).toBe(false);
  });

  it("the notice does not pollute the licence listing", async () => {
    expect((await listLicences()).some((l) => sameTar(l.id, noticeId))).toBe(false);
  });

  describe.skipIf(!docker)("after `npm run erase`", () => {
    beforeAll(async () => {
      const { stdout } = await erase(id);
      expect(stdout).toMatch(/2 of 2 version file\(s\) overwritten/);
      await new Promise((r) => setTimeout(r, 3_500)); // the app's lists are rebuilt at most every 3 seconds
    }, LONG);

    it("the Registry serves only tombstones; the chain still holds both fingerprints", async () => {
      for (const n of [1, 2]) {
        const v = (await fetch(`${REGISTRY}/api/v1/TAR/version/${id}:${n}`).then((x) => x.json())) as { data: unknown };
        expect(isTombstone(v.data)).toBe(true);
        expect(v.data).toEqual({ withdrawn: noticeId });
        const raw = await fetch(`${REGISTRY}/api/v1/TAR/version/raw/${id}:${n}`).then((x) => x.text());
        expect(raw).toBe(JSON.stringify({ withdrawn: noticeId }));
      }
      expect((await chain.state(parseTarId(id).contract)).totalVersions).toBe(2);
    });

    it("the Registry's search no longer finds the number or the name", async () => {
      for (const value of [number, name]) {
        const res = await fetch(`${REGISTRY}/api/v1/TAR/find`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ x: value }) });
        expect(res.status, value).toBe(404);
      }
    });

    it("verification still answers withdrawn (the notice is checked before the content)", async () => {
      const r = await verifyLicence(id, deps());
      expect(r.verdict).toBe("withdrawn");
      // The app hiding the notice but refusing the record: the claim is not trusted either way.
      const hidden = await verifyLicence(id, liveDeps(config, { fetchWithdrawal: async () => null }));
      expect(hidden.verdict).toBe("unverifiable");
      expect(hidden.reason).toBe("withdrawal_unverified");
      // The tombstone read straight from the Registry, with the notice hidden: a lying store.
      const direct = async (asked: string) => {
        const v = (await fetch(`${REGISTRY}/api/v1/TAR/${asked}`).then((x) => x.json())) as { version: number; data: unknown; checksum: string };
        return { version: v.version, data: v.data, checksum: v.checksum };
      };
      const lying = await verifyLicence(id, liveDeps(config, { fetchWithdrawal: async () => null, fetchLatest: direct }));
      expect(lying.verdict).toBe("tampered");
      expect(lying.reason).toBe("registry_mismatch");
    });

    it("the number is gone; the office shows the record as erased", async () => {
      expect((await fetch(`${APP}/api/register?number=${number}`, { cache: "no-store" })).status).toBe(404);
      expect((await listLicences("oik")).some((l) => l.id === id)).toBe(false);
      const { body } = await officeGet<{ record: OfficeRecord }>(`/api/issuer/licences/${encodeURIComponent(id)}?issuer=oik`);
      expect(body.record).toMatchObject({ licence: null, erased: true, withdrawal: { notice: noticeId } });
      const notices = await officeGet<{ withdrawals: WithdrawalRecord[] }>("/api/issuer/withdrawals?issuer=oik");
      expect(notices.body.withdrawals.find((w) => sameTar(w.licence, id))?.erased).toBe(true);
    });

    it("running it again changes nothing", async () => {
      const { stdout } = await erase(id);
      expect(stdout).toMatch(/0 of 2 version file\(s\) overwritten, 2 already erased/);
    }, LONG);

    it("it refuses a record without a verified notice", async () => {
      const other = await mustIssue({ holderName: "Pa Njoftim" });
      await expect(erase(other.id)).rejects.toMatchObject({ code: 2 });
      expect((await verifyLicence(other.id, deps())).verdict).toBe("valid");
    }, LONG);
  });
});
