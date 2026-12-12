/**
 * Runs the whole lifecycle against the real Registry and chain, for one issuer, and prints what
 * came back: profile, issue, read, update, read an old version, verify, verify a tampered payload.
 *
 *   npm run lifecycle            # the Chamber of Nurses (oik)
 *   npm run lifecycle -- omk     # the Chamber of Doctors
 *
 * It writes to that issuer's Registry directly, from this process: stop every other writer (the
 * app's issuing screens, the seed, the integration tests) first.
 *
 * EVERY RUN LEAVES A PERMANENT RECORD: a REVOKED licence with a random number (OIK-5xxxxx to
 * OIK-9xxxxx by default; OMK- with `-- omk`) and its four versions stay in that issuer's Registry and
 * on the chain. The Registry cannot delete it, it appears in the office's licence list and the public
 * register, and its number cannot be issued again while that store exists (duplicate check). Run it
 * before a demo on a store you are willing to wipe, or accept the extra record. The random range
 * stays clear of the seed's numbers (100001 to 100042).
 */
import { ISSUERS, ISSUER_IDS, isIssuerId, numberPrefix, type IssuerId } from "../src/lib/licence/profile";
import { backends, ensureProfile, historyOnServer, issueLicence, recordEvent, verifyOnServer } from "../src/lib/server/service";
import { toCredentialFile, type IssueInput } from "../src/lib/licence/types";
import type { VerificationResult } from "../src/lib/licence/verify";

const line = (title: string) => console.log(`\n=== ${title} ${"=".repeat(Math.max(0, 70 - title.length))}`);
const show = (r: VerificationResult) => {
  const p = r.presented ?? r.latest;
  console.log(`verdict        ${r.verdict} (${r.reason})`);
  if (p) {
    console.log(`computed here  ${p.computed}   <- SHA-256(JCS(payload)), version ${p.version}`);
    console.log(`on-chain       ${p.onChain}   <- getChecksum(${p.version - 1}) on ${r.contract}`);
    console.log(`match          ${p.match}`);
  }
  console.log(`versions on-chain ${r.totalVersions}, owner ${r.trust.owner} (trusted: ${r.trust.ownerTrusted}, issuer: ${r.trust.issuer}), profile verified: ${r.trust.profileVerified}`);
};

/** What each issuer's lifecycle issues. A fictional person. */
const SAMPLE: Record<IssuerId, Omit<IssueInput, "licenceNumber">> = {
  oik: { issuer: "oik", holderName: "Arbër Çollaku", profession: "nurse", validFrom: "2026-11-24", validUntil: "2031-11-23" },
  omk: { issuer: "omk", holderName: "Dafina Krasniqi", profession: "specialist_doctor", specialty: "cardiology", validFrom: "2026-11-24", validUntil: "2031-11-23" },
};

async function main() {
  const arg = process.argv[2] ?? "oik";
  if (!isIssuerId(arg)) throw Object.assign(new Error(`Unknown issuer "${arg}". Use one of: ${ISSUER_IDS.join(", ")}`), { name: "UsageError" });
  const issuer: IssuerId = arg;
  const { cfg, registries } = backends();
  const registry = registries[issuer];
  console.log(`Issuer ${issuer} (${ISSUERS[issuer].name.en}), wallet ${cfg.issuers[issuer].wallet}`);
  console.log(`Registry ${cfg.issuers[issuer].registryUrl}   chain ${cfg.chainId} via ${cfg.chainRpcUrl}`);

  line("TAR Profile");
  const { rootId, profileId } = await ensureProfile(issuer);
  console.log(`root schema  ${rootId}\nprofile      ${profileId}`);

  line("1. Issue (POST /api/v1/TAR)");
  // 500000 to 999999: clear of the seed's numbers (scripts/seed-data.ts) and the video's OMK-100042.
  const number = `${numberPrefix(issuer)}-${String(Math.floor(Math.random() * 500000) + 500000)}`;
  const t0 = Date.now();
  const issued = await issueLicence(
    { ...SAMPLE[issuer], licenceNumber: number },
    (s) => console.log(`  step ${s.step}${"checksum" in s ? ` ${s.checksum}` : ""}${"onChain" in s ? ` ${s.onChain}` : ""}${"bytes" in s ? ` ${s.bytes} bytes` : ""}`),
  );
  console.log(`took ${Date.now() - t0} ms`);
  console.log(JSON.stringify(issued, null, 2));

  line("2. Read latest (GET /api/v1/TAR/{id})");
  console.log(JSON.stringify(await registry.read(issued.id)));

  line("3. Verify the issued licence");
  show(await verifyOnServer(issued.id));

  line("4. Update: suspend (PUT /api/v1/TAR/{id})");
  const suspended = await recordEvent(issued.id, { type: "suspended", reason: "administrative" });
  console.log(JSON.stringify(suspended));

  line("5. Read old version (GET /api/v1/TAR/version/{id}:1)");
  const v1 = await registry.readVersion(issued.id, 1);
  console.log(JSON.stringify(v1));

  line("6. Verify by link after the update");
  show(await verifyOnServer(issued.id));

  line("7. Verify the holder's old file (version 1) after the update");
  const oldFile = toCredentialFile(v1.id, v1.version, v1.data);
  const old = await verifyOnServer(oldFile.id, oldFile);
  show(old);
  console.log(`file is superseded: ${old.presentedSuperseded}; current verdict comes from version ${old.latest?.version}`);

  line("8. Verify a tampered file (one letter of the name changed)");
  const name = (v1.data as { holderName: string }).holderName;
  const tampered = { ...oldFile, data: { ...(v1.data as object), holderName: `${name.slice(0, -1)}${name.endsWith("a") ? "e" : "a"}` } };
  show(await verifyOnServer(tampered.id, tampered));

  line("9. Reinstate, then revoke (versions 3 and 4)");
  await recordEvent(issued.id, { type: "reinstated" });
  const revoked = await recordEvent(issued.id, { type: "revoked", reason: "disciplinary_decision" });
  console.log(`now at version ${revoked.version}`);
  show(await verifyOnServer(issued.id));

  line("10. History: every version checked against the contract");
  for (const e of await historyOnServer(issued.id))
    console.log(`  v${e.proof.version}  ${e.licence?.["@type"]} ${e.licence?.event.type.padEnd(10)} ${e.licence?.status.padEnd(9)} match=${e.proof.match}  ${e.proof.onChain}`);

  line("11. Unknown id");
  show(await verifyOnServer(`urn:tar:eip155.${cfg.chainId}:${"ab".repeat(20)}`));

  line("Left behind");
  console.log(`${number} (${issued.id}) stays in the ${issuer} Registry and on the chain as a REVOKED licence with`);
  console.log(`${revoked.version} versions. It cannot be deleted, it is listed in the office and the public register, and`);
  console.log(`its number cannot be issued again while this store exists.`);
}

main().catch((err) => {
  console.error(`${err?.name}: ${err?.message}`, err?.failure ?? "");
  process.exit(1);
});
