/**
 * The key that encrypts the staff's TOTP secrets. Derived (HKDF-SHA256) from APP_SECRET; on the
 * local chain, when APP_SECRET is empty, from a random key file created once at
 * data/app-secret.key with mode 600. On any other chain APP_SECRET is required: without it this
 * throws ConfigError (the office answers "setup_problem"), and the file is never used there.
 */
import { randomBytes, hkdfSync } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { ConfigError, LOCAL_CHAIN_ID, serverConfig } from "../../config";

const keyFile = () => path.join(process.cwd(), "data", "app-secret.key");

function fileSecret(): string {
  const file = keyFile();
  try {
    return fs.readFileSync(file, "utf8").trim();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const secret = randomBytes(32).toString("hex");
  try {
    // "wx": never overwrite a key another process created in the meantime.
    fs.writeFileSync(file, `${secret}\n`, { mode: 0o600, flag: "wx" });
    return secret;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") return fs.readFileSync(file, "utf8").trim();
    throw err;
  }
}

const cache = new Map<string, Buffer>();

/** A 32-byte key for one purpose (e.g. "totp"), derived from the app secret. */
export function appKey(purpose: string): Buffer {
  const hit = cache.get(purpose);
  if (hit) return hit;
  const cfg = serverConfig();
  if (!cfg.appSecret && cfg.chainId !== LOCAL_CHAIN_ID)
    throw new ConfigError(`APP_SECRET must be set on chain ${cfg.chainId}: the key file data/app-secret.key is a default on chain ${LOCAL_CHAIN_ID} only`);
  const secret = cfg.appSecret || fileSecret();
  if (secret.length < 32) throw new Error("The app secret is too short");
  const key = Buffer.from(hkdfSync("sha256", Buffer.from(secret, "utf8"), Buffer.from("licenca-app-secret"), Buffer.from(purpose), 32));
  cache.set(purpose, key);
  return key;
}
