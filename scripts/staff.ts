/**
 * Staff accounts of the Chamber office, from the operator's shell. Talks to the app's database
 * only (never to a Registry).
 *
 *   npm run staff:init                  # the standard accounts of every chamber; creates only the missing ones
 *   npm run staff:reset -- <username>   # new initial password, two-factor cleared, signed out, unlocked
 *   npm run staff:enable -- <username>  # re-enable a disabled account
 *   npm run staff:disable -- <username> # disable an account at once and end its sessions
 *   npm run staff:reset-all             # every account: new initial password, two-factor cleared, enabled;
 *                                       # the file below is REPLACED with this one list
 *
 * `init` plans, per chamber: <chamber>.admin, .admin2, .admin3 (administrators), .officer, and
 * .registrar1, .registrar2, .registrar3: three of each role a two-person rule needs, so one can be
 * away or disabled and two remain. It creates whichever of these usernames do not exist yet (an
 * existing chamber is topped up; nothing existing is changed), each with a random initial password
 * that must be changed at the first sign-in (two-factor is set up then). The passwords are printed
 * once and appended to data/initial-staff-accounts.txt (git-ignored, mode 600): hand each one over,
 * then delete the file.
 *
 * In the office, account changes that give power need two administrators. `enable` is the
 * operator's recovery when a chamber is left with fewer than two enabled administrators. `disable`
 * is the operator's way to stop an ADMINISTRATOR when the office refuses (`below_minimum`: it would
 * leave fewer than two enabled administrators, so one administrator cannot lock the others out).
 * Credentials from this script are exempt from the 24-hour wait before two-person licence actions.
 */
import fs from "node:fs";
import path from "node:path";
import { ISSUER_IDS, type IssuerId } from "../src/lib/licence/profile";
import { createAccount, findByUsername, listAccounts, normaliseUsername, resetPassword, setDisabled } from "../src/lib/server/auth/accounts";
import { audit } from "../src/lib/server/auth/audit";
import type { StaffRole } from "../src/lib/server/auth/roles";
import { close } from "../src/lib/server/db";

const OUT = path.join(process.cwd(), "data", "initial-staff-accounts.txt");

const NAMES: Record<IssuerId, string> = { oik: "Kosovo Chamber of Nurses (OIK)", omk: "Kosovo Chamber of Doctors (OMK)" };
const PLAN: { suffix: string; displayName: string; role: StaffRole }[] = [
  { suffix: "admin", displayName: "Account administrator", role: "admin" },
  { suffix: "admin2", displayName: "Account administrator 2", role: "admin" },
  { suffix: "admin3", displayName: "Account administrator 3", role: "admin" },
  { suffix: "officer", displayName: "Licensing officer", role: "officer" },
  { suffix: "registrar1", displayName: "Registrar 1", role: "registrar" },
  { suffix: "registrar2", displayName: "Registrar 2", role: "registrar" },
  { suffix: "registrar3", displayName: "Registrar 3", role: "registrar" },
];

const SCRIPT = { accountId: null, username: "staff-script" };

function writeOut(lines: string[]): void {
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  const header = [
    `# Licenca: initial staff passwords, written ${new Date().toISOString()}`,
    "# Each must be changed at the first sign-in. Hand them over, then delete this file.",
    "",
  ];
  fs.appendFileSync(OUT, `${[...header, ...lines, ""].join("\n")}\n`, { mode: 0o600 });
  fs.chmodSync(OUT, 0o600);
}

async function init(): Promise<void> {
  const lines: string[] = [];
  for (const chamber of ISSUER_IDS) {
    const missing: typeof PLAN = [];
    for (const p of PLAN) if (!(await findByUsername(`${chamber}.${p.suffix}`))) missing.push(p);
    if (!missing.length) {
      console.log(`${NAMES[chamber]}: all ${PLAN.length} standard accounts exist; nothing changed.`);
      continue;
    }
    console.log(`${NAMES[chamber]}: creating ${missing.length} account(s).`);
    for (const p of missing) {
      const username = `${chamber}.${p.suffix}`;
      const { account, initialPassword } = await createAccount({ username, displayName: p.displayName, chamber, role: p.role });
      await audit({ ...SCRIPT, chamber }, { action: "staff.create", outcome: "success", details: { target: account.id, targetUsername: username, role: p.role, via: "staff:init" } });
      lines.push(`${username.padEnd(16)}  ${p.role.padEnd(9)}  ${initialPassword}`);
      console.log(`  ${username.padEnd(16)}  ${p.role.padEnd(9)}  ${initialPassword}`);
    }
  }
  if (lines.length) {
    writeOut(lines);
    console.log(`\nThe initial passwords are also in ${path.relative(process.cwd(), OUT)} (git-ignored). Hand them over, then delete the file.`);
  }
}

async function reset(name: string | undefined): Promise<void> {
  const username = normaliseUsername(name);
  const account = username ? await findByUsername(username) : null;
  if (!account) {
    console.error(`No account named "${name ?? ""}". Usage: npm run staff:reset -- <username>`);
    process.exitCode = 1;
    return;
  }
  const { initialPassword } = await resetPassword(account.id);
  await audit({ ...SCRIPT, chamber: account.chamber }, { action: "staff.reset_password", outcome: "success", details: { target: account.id, targetUsername: account.username, via: "staff:reset" } });
  writeOut([`${account.username.padEnd(16)}  ${account.role.padEnd(9)}  ${initialPassword}   (reset)`]);
  console.log(`${account.username}: new initial password (must be changed at the next sign-in; two-factor is set up again):`);
  console.log(`  ${initialPassword}`);
  console.log(`Also appended to ${path.relative(process.cwd(), OUT)}.`);
}

/**
 * A fresh start for every account of every chamber: missing standard accounts are created, then each
 * account gets a new initial password (two-factor cleared, signed out, unlocked) and is enabled.
 * The passwords go to the file only, which is replaced, not appended to; nothing is printed but the
 * usernames. Pending proposals are left as they are.
 */
async function resetAll(): Promise<void> {
  for (const chamber of ISSUER_IDS)
    for (const p of PLAN) {
      const username = `${chamber}.${p.suffix}`;
      if (await findByUsername(username)) continue;
      const { account } = await createAccount({ username, displayName: p.displayName, chamber, role: p.role });
      await audit({ ...SCRIPT, chamber }, { action: "staff.create", outcome: "success", details: { target: account.id, targetUsername: username, role: p.role, via: "staff:reset-all" } });
    }
  const lines: string[] = [];
  for (const chamber of ISSUER_IDS) {
    lines.push(`## ${NAMES[chamber]}`);
    for (const account of await listAccounts(chamber)) {
      if (account.disabled) {
        await setDisabled(account.id, false);
        await audit({ ...SCRIPT, chamber }, { action: "staff.enable", outcome: "success", details: { target: account.id, targetUsername: account.username, via: "staff:reset-all" } });
      }
      const { initialPassword } = await resetPassword(account.id);
      await audit({ ...SCRIPT, chamber }, { action: "staff.reset_password", outcome: "success", details: { target: account.id, targetUsername: account.username, via: "staff:reset-all" } });
      lines.push(`${account.username.padEnd(16)}  ${account.role.padEnd(9)}  ${initialPassword}   ${account.displayName}`);
      console.log(`  ${account.username.padEnd(16)}  ${account.role}`);
    }
    lines.push("");
  }
  fs.rmSync(OUT, { force: true });
  writeOut(lines);
  console.log(`\nEvery account above has a new initial password, in ${path.relative(process.cwd(), OUT)} (replaced; git-ignored, mode 600).`);
  console.log("Each must be changed, and an authenticator set up, at the first sign-in.");
}

async function enable(name: string | undefined): Promise<void> {
  const username = normaliseUsername(name);
  const account = username ? await findByUsername(username) : null;
  if (!account) {
    console.error(`No account named "${name ?? ""}". Usage: npm run staff:enable -- <username>`);
    process.exitCode = 1;
    return;
  }
  if (!account.disabled) {
    console.log(`${account.username} is already enabled; nothing changed.`);
    return;
  }
  await setDisabled(account.id, false);
  await audit({ ...SCRIPT, chamber: account.chamber }, { action: "staff.enable", outcome: "success", details: { target: account.id, targetUsername: account.username, via: "staff:enable" } });
  console.log(`${account.username} (${account.role}) is enabled again. It signs in with its existing password and authenticator.`);
}

/** Disables an account at once (any role, no minimum: the operator decides) and ends its sessions. */
async function disable(name: string | undefined): Promise<void> {
  const username = normaliseUsername(name);
  const account = username ? await findByUsername(username) : null;
  if (!account) {
    console.error(`No account named "${name ?? ""}". Usage: npm run staff:disable -- <username>`);
    process.exitCode = 1;
    return;
  }
  if (account.disabled) {
    console.log(`${account.username} is already disabled; nothing changed.`);
    return;
  }
  // setDisabled deletes the account's sessions in the same transaction.
  await setDisabled(account.id, true);
  await audit({ ...SCRIPT, chamber: account.chamber }, { action: "staff.disable", outcome: "success", details: { target: account.id, targetUsername: account.username, via: "staff:disable" } });
  console.log(`${account.username} (${account.role}) is disabled and signed out everywhere. Re-enable it with npm run staff:enable -- ${account.username}.`);
}

async function main(): Promise<void> {
  const [command, arg] = process.argv.slice(2);
  try {
    if (command === "init") await init();
    else if (command === "reset") await reset(arg);
    else if (command === "enable") await enable(arg);
    else if (command === "disable") await disable(arg);
    else if (command === "reset-all") await resetAll();
    else {
      console.error("Usage: tsx scripts/staff.ts init | reset <username> | enable <username> | disable <username> | reset-all");
      process.exitCode = 1;
    }
  } catch (err) {
    const msg = err instanceof Error ? `${err.name}: ${err.message}` : "unknown error";
    console.error(`Failed: ${msg}. Is the database running ("npm run registry:up") and DATABASE_URL right?`);
    process.exitCode = 1;
  } finally {
    await close();
  }
}

void main();
