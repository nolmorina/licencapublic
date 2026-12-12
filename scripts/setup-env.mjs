#!/usr/bin/env node
/**
 * npm run setup: prepares .env for the local demo. Plain Node, no dependencies.
 *
 *   1. Creates .env from .env.example when .env does not exist.
 *   2. Sets .env to mode 600 (owner only) on every run, also when it already existed with a wider
 *      mode: it holds keys and tokens.
 *   3. Fills SERVICE_TOKEN and APP_SECRET with fresh random values (64 hex characters each; the app
 *      needs at least 32, src/lib/config.ts) ONLY where they are empty. A value that is set is
 *      never changed.
 *
 * It never prints a secret: only the names of the settings it filled. Safe to run again: a second
 * run finds both set and changes nothing.
 *
 * APP_SECRET is left empty when data/app-secret.key already exists: that file is the key the app
 * has been using (src/lib/server/auth/secret.ts), and a new APP_SECRET would make every enrolled
 * authenticator invalid. The file's content is never read here; only whether it exists.
 *
 * Another folder (for a trial on a copy): `node scripts/setup-env.mjs --dir <folder>`, or the
 * environment variable LICENCA_SETUP_DIR. The folder must hold .env.example (or .env).
 */
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const FILLED = ["SERVICE_TOKEN", "APP_SECRET"];

function rootDir() {
  const args = process.argv.slice(2);
  const at = args.indexOf("--dir");
  if (at !== -1) {
    if (!args[at + 1]) {
      console.error("Usage: node scripts/setup-env.mjs [--dir <folder>]");
      process.exit(2);
    }
    return path.resolve(args[at + 1]);
  }
  if (process.env.LICENCA_SETUP_DIR) return path.resolve(process.env.LICENCA_SETUP_DIR);
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
}

/** The value of a `KEY=value` line, without surrounding quotes or a trailing comment. */
function valueOf(line) {
  let v = line.slice(line.indexOf("=") + 1).trim();
  if ((v.startsWith('"') && v.endsWith('"') && v.length >= 2) || (v.startsWith("'") && v.endsWith("'") && v.length >= 2)) {
    return v.slice(1, -1).trim();
  }
  const hash = v.search(/\s#/);
  if (hash !== -1) v = v.slice(0, hash).trim();
  return v;
}

function main() {
  const root = rootDir();
  const envFile = path.join(root, ".env");
  const example = path.join(root, ".env.example");

  if (!fs.existsSync(envFile)) {
    if (!fs.existsSync(example)) {
      console.error(`No .env and no .env.example in ${root}. Run this from the project folder.`);
      process.exit(1);
    }
    fs.copyFileSync(example, envFile, fs.constants.COPYFILE_EXCL);
    console.log("Created .env from .env.example.");
  }
  // Owner-only on every run: an existing .env may have been created 644 by hand or by an older
  // version of this script. (No effect on Windows, where modes do not apply.)
  if ((fs.statSync(envFile).mode & 0o777) !== 0o600) {
    fs.chmodSync(envFile, 0o600);
    console.log("Set .env to mode 600 (owner only).");
  }

  const text = fs.readFileSync(envFile, "utf8");
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text.split(/\r?\n/);
  // Create the Docker bind mount as the host user before Compose starts.
  fs.mkdirSync(path.join(root, "data"), { recursive: true, mode: 0o700 });
  const keyFileInUse = fs.existsSync(path.join(root, "data", "app-secret.key"));
  const filled = [];
  const kept = [];

  for (const name of FILLED) {
    const pattern = new RegExp(`^\\s*(?:export\\s+)?${name}\\s*=`);
    // The last line that sets the name wins, as with docker compose --env-file and node --env-file.
    let last = -1;
    lines.forEach((line, i) => { if (pattern.test(line)) last = i; });
    if (last !== -1 && valueOf(lines[last]) !== "") {
      kept.push(name);
      continue;
    }
    if (name === "APP_SECRET" && keyFileInUse) {
      console.log("APP_SECRET left empty: data/app-secret.key already holds the key in use (a new one would invalidate enrolled authenticators).");
      continue;
    }
    const line = `${name}=${randomBytes(32).toString("hex")}`;
    if (last !== -1) lines[last] = line;
    else {
      while (lines.length && lines[lines.length - 1] === "") lines.pop();
      lines.push(line, "");
    }
    filled.push(name);
  }

  // On Linux the container writes to a directory owned by the invoking user.
  if (process.platform === "linux" && process.getuid() !== 0) {
    for (const [name, id] of [["APP_UID", process.getuid()], ["APP_GID", process.getgid()]]) {
      if (!lines.some(line => line.startsWith(name + "="))) {
        lines.push(name + "=" + id, "");
        filled.push(name);
      }
    }
  }
  if (filled.length) {
    const tmp = `${envFile}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, lines.join(eol), { mode: 0o600 });
    fs.chmodSync(tmp, 0o600); // writeFileSync's mode is filtered by the umask
    fs.renameSync(tmp, envFile);
    console.log(`Filled in .env with new random values: ${filled.join(", ")}.`);
  }
  if (kept.length) console.log(`Already set, not changed: ${kept.join(", ")}.`);
  if (!filled.length) console.log(".env needs nothing more.");
}

main();
