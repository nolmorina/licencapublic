/**
 * Erase the stored copies of a licence its Chamber has withdrawn from public view.
 *
 *   npm run erase -- <TAR id>              # erase
 *   npm run erase -- <TAR id> --dry-run    # say what would be done, change nothing
 *
 * Run it on the machine that hosts the chamber's Registry, in the project folder: it needs Docker
 * and the compose file `registry/docker-compose.yml` (with `.env`). The application server has no
 * Docker access and never runs this.
 *
 * WHY THIS TOUCHES THE STORE DIRECTLY: the Registry image (v0.0.5 and v0.0.9 alike) has no working delete
 * (`DELETE /TAR/{id}` answers 204 and changes nothing). Its store is the volume at `/data` in the
 * chamber's Registry container: `TARReceipts.csv` has one line per version,
 * `<TAR id>;<receipt GUID>;<checksum>;<version>` (that is how the Registry counts versions, so it
 * is left untouched), and `<receipt GUID>.json` holds that version's payload exactly as it was sent.
 * This script overwrites every version's JSON file of the record with a tombstone that holds no
 * personal data, `{"withdrawn":"<notice TAR id>"}`. Observed on v0.0.5 (2026-11-25): the Registry
 * reads these files on every request (no cache, no restart needed), `find` no longer matches the
 * erased number or name, later writes work, and the chain is untouched.
 *
 * It refuses unless a withdrawal notice for the record VERIFIES on the chain exactly as a browser
 * verifies it (`verifyLicence` must answer `withdrawn`): the notice's contract deployed by the same
 * chamber wallet as the licence's, unchanged, naming this record. It is idempotent: files that
 * already hold the tombstone are left alone.
 */
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { ISSUERS, type IssuerId } from "../src/lib/licence/profile";
import { verifyLicence } from "../src/lib/licence/verify";
import { canonicalize } from "../src/lib/registry/canonical";
import { isTarId, parseTarId, sameTar } from "../src/lib/registry/tar-id";
import { isTombstone, tombstoneFor } from "../src/lib/licence/withdrawal";
import { backends, serverVerifierDeps } from "../src/lib/server/service";

const run = promisify(execFile);

/** The compose service of each chamber's Registry (registry/docker-compose.yml). */
const SERVICE: Record<IssuerId, string> = { oik: "registry-api", omk: "registry-api-doctors" };
const ROOT = path.resolve(__dirname, "..");
const COMPOSE_FILE = path.join(ROOT, "registry", "docker-compose.yml");
const ENV_FILE = path.join(ROOT, ".env");
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

class Refusal extends Error {}

function dockerBinary(): string {
  if (process.env.DOCKER_BIN) return process.env.DOCKER_BIN;
  const desktop = path.join(os.homedir(), ".docker", "bin", "docker");
  return existsSync(desktop) ? desktop : "docker";
}

/**
 * Run one command in the chamber's Registry container. Arguments are passed as an array (no shell
 * on this side); inside the container the script is a fixed string and every value reaches it as a
 * positional parameter ("$1", "$2"), never spliced into it.
 */
async function inContainer(service: string, script: string, ...args: string[]): Promise<string> {
  const compose = ["compose", ...(existsSync(ENV_FILE) ? ["--env-file", ENV_FILE] : []), "-f", COMPOSE_FILE];
  const { stdout } = await run(dockerBinary(), [...compose, "exec", "-T", service, "sh", "-c", script, "sh", ...args], {
    cwd: ROOT, maxBuffer: 32 * 1024 * 1024,
  });
  return stdout;
}

interface Row {
  id: string;
  guid: string;
  version: number;
}

async function main() {
  const args = process.argv.slice(2);
  const dryRun = args.includes("--dry-run");
  const ids = args.filter((a) => a !== "--dry-run");
  if (ids.length !== 1) throw new Refusal("Usage: npm run erase -- <TAR id> [--dry-run]");
  const tarId = ids[0];
  // The id reaches nothing before it is known to be exactly a TAR id: urn:tar:eip155.<digits>:<40 hex>.
  if (!isTarId(tarId)) throw new Refusal(`Not a TAR id: ${JSON.stringify(String(ids[0]).slice(0, 120))}`);

  const { cfg, registries, chain } = backends();
  if (parseTarId(tarId).chainId !== cfg.chainId) throw new Refusal(`The id names chain ${parseTarId(tarId).chainId}; this project is configured for chain ${cfg.chainId}.`);

  // 1. A verified withdrawal notice, checked on the chain exactly as a browser checks it.
  const result = await verifyLicence(tarId, await serverVerifierDeps());
  if (result.verdict !== "withdrawn" || !result.withdrawal || !result.trust.issuer) {
    throw new Refusal(`No verified withdrawal notice for ${tarId} (verification answered "${result.verdict}", ${result.reason}). Nothing was changed.`);
  }
  const issuer = result.trust.issuer;
  const noticeId = result.withdrawal.noticeId;
  const total = result.totalVersions ?? 0;
  console.log(`Record      ${tarId}`);
  console.log(`Chamber     ${ISSUERS[issuer].name.en} (${issuer}), Registry ${cfg.issuers[issuer].registryUrl}, service ${SERVICE[issuer]}`);
  console.log(`Notice      ${noticeId} (${result.withdrawal.category}, ${result.withdrawal.date}), verified on chain ${cfg.chainId}`);
  console.log(`Versions    ${total} on the chain`);

  // 2. That chamber's Registry must be the one holding the record.
  try {
    await registries[issuer].readVersion(tarId, 1);
  } catch {
    throw new Refusal(`The Registry of ${issuer} (${cfg.issuers[issuer].registryUrl}) does not hold ${tarId}. Nothing was changed.`);
  }

  // 3. The record's versions, from the Registry's own index. The index itself is not changed.
  const csv = await inContainer(SERVICE[issuer], 'cat /data/TARReceipts.csv');
  const rows: Row[] = csv.split(/\r?\n/).flatMap((line) => {
    const [id, guid, , version] = line.split(";");
    return id && isTarId(id) && sameTar(id, tarId) && GUID.test(guid ?? "") ? [{ id, guid, version: Number(version) }] : [];
  });
  rows.sort((a, b) => a.version - b.version);
  if (rows.length === 0) throw new Refusal(`The store index of ${SERVICE[issuer]} has no line for ${tarId}. Nothing was changed.`);
  if (rows.length !== total) console.warn(`Warning     the index lists ${rows.length} versions, the chain ${total}; erasing the ${rows.length} listed.`);

  // 4. Overwrite each version's payload with the tombstone (written to a temporary name, then moved into place).
  const tombstone = canonicalize(tombstoneFor(noticeId));
  let written = 0;
  for (const row of rows) {
    const file = `/data/${row.guid}.json`;
    const current = await inContainer(SERVICE[issuer], 'cat "/data/$1.json"', row.guid);
    let already = false;
    try {
      already = isTombstone(JSON.parse(current)) && current === tombstone;
    } catch {
      already = false;
    }
    if (already) {
      console.log(`  version ${row.version}  ${file}  already erased`);
      continue;
    }
    if (dryRun) {
      console.log(`  version ${row.version}  ${file}  would be overwritten (${Buffer.byteLength(current)} bytes)`);
      continue;
    }
    await inContainer(SERVICE[issuer], 'printf "%s" "$1" > "/data/.$2.tmp" && mv "/data/.$2.tmp" "/data/$2.json"', tombstone, row.guid);
    written += 1;
    console.log(`  version ${row.version}  ${file}  overwritten with ${tombstone}`);
  }

  if (dryRun) {
    console.log(`\nDry run: nothing was changed.`);
    return;
  }

  // 5. Read back through the Registry's API: every version must now be the tombstone.
  const after = await Promise.all(rows.map((r) => registries[issuer].readVersion(tarId, r.version)));
  const bad = after.filter((v) => !isTombstone(v.data) || canonicalize(v.data) !== tombstone);
  if (bad.length > 0) throw new Error(`Read-back failed for version(s) ${bad.map((v) => v.version).join(", ")}: the Registry still serves other content.`);
  const { totalVersions } = await chain.state(parseTarId(tarId).contract);
  console.log(`\n${written} of ${rows.length} version file(s) overwritten${written < rows.length ? `, ${rows.length - written} already erased` : ""}.`);
  console.log(`Read back through the Registry: every version is the tombstone. The contract still holds ${totalVersions} fingerprint(s); the index was not changed.`);
}

main().catch((err) => {
  if (err instanceof Refusal) {
    console.error(`Refused: ${err.message}`);
    process.exit(2);
  }
  const text = err instanceof Error ? err.message : String(err);
  console.error(`Failed: ${text.split("\n")[0]}`);
  process.exit(1);
});
