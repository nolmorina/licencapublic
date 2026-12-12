/**
 * The only thing this application stores itself: the TAR ids of the root schema and the licence
 * profile each issuer registered in its own Registry, per chain. Everything else (licences,
 * versions) lives in the Registries and is found through them. The file is git-ignored because
 * ids differ on every fresh chain.
 *
 * Shape: { "<chainId>": { "oik": { rootId, profileId }, "omk": { rootId, profileId } } }.
 * The single-issuer shape written before the doctors were added, { "<chainId>": { rootId,
 * profileId } }, is read as the nurses' (`oik`) entry, so existing data keeps working; it is
 * rewritten in the new shape the next time anything is stored.
 */
import { promises as fs } from "node:fs";
import path from "node:path";
import { isIssuerId, type IssuerId } from "../licence/profile";

export interface IssuerState {
  rootId: string;
  profileId: string;
}

/** @deprecated Name kept for callers; one issuer's ids. */
export type ChainState = IssuerState;

type ChainEntry = Partial<Record<IssuerId, IssuerState>>;

/** Resolved on each use (not at import), so the working directory decides, as it always did. */
const stateFile = () => path.join(process.cwd(), "data", "state.json");

/**
 * The state file exists but cannot be read or parsed. Never treated as "empty": an empty state
 * makes the app register a new root schema and profile, and every licence issued under the old
 * profile would then verify as "untrusted". The operator has to repair or restore the file.
 */
export class StateFileError extends Error {
  constructor(public readonly file: string, cause: string) {
    super(`The app's state file data/state.json cannot be read (${cause}). Restore it from a backup or repair it; the app will not register a new profile over it. See README, "If data/state.json is lost".`);
    this.name = "StateFileError";
  }
}

function isIssuerState(v: unknown): v is IssuerState {
  return !!v && typeof v === "object" && typeof (v as IssuerState).rootId === "string" && typeof (v as IssuerState).profileId === "string";
}

/** One chain's entry in the current shape, whatever shape the file has. */
function normalise(entry: unknown): ChainEntry {
  if (isIssuerState(entry)) return { oik: { rootId: entry.rootId, profileId: entry.profileId } }; // single-issuer shape
  const out: ChainEntry = {};
  if (entry && typeof entry === "object")
    for (const [key, value] of Object.entries(entry)) if (isIssuerId(key) && isIssuerState(value)) out[key] = value;
  return out;
}

/** The whole file. Missing file: empty (a fresh setup). Unreadable or not a JSON object: StateFileError. */
async function readAll(): Promise<Record<string, ChainEntry>> {
  const file = stateFile();
  let text: string;
  try {
    text = await fs.readFile(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return {};
    throw new StateFileError(file, (err as NodeJS.ErrnoException)?.code ?? "read error");
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new StateFileError(file, "not valid JSON");
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new StateFileError(file, "not a JSON object");
  return Object.fromEntries(Object.entries(raw).map(([chain, entry]) => [chain, normalise(entry)]));
}

export async function readIssuerState(chainId: number, issuer: IssuerId): Promise<IssuerState | null> {
  return (await readAll())[String(chainId)]?.[issuer] ?? null;
}

export async function readChainStates(chainId: number): Promise<ChainEntry> {
  return (await readAll())[String(chainId)] ?? {};
}

// Two issuers may register their profiles at the same time: the read-modify-write of the file is
// serialised so neither overwrites the other's ids. On globalThis, like the write queues, because
// route handlers may each hold their own copy of this module.
const shared = globalThis as unknown as { __licencaStateWrite?: { tail: Promise<unknown> } };
const writing = (shared.__licencaStateWrite ??= { tail: Promise.resolve() });

export function writeIssuerState(chainId: number, issuer: IssuerId, state: IssuerState): Promise<void> {
  const run = writing.tail.then(async () => {
    const all = await readAll();
    all[String(chainId)] = { ...(all[String(chainId)] ?? {}), [issuer]: state };
    // Atomic: write a temporary file next to it, then rename over it (same directory, so the same
    // file system). A crash leaves either the old file or the new one, never half of one.
    const file = stateFile();
    const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
    await fs.mkdir(path.dirname(file), { recursive: true });
    try {
      await fs.writeFile(temp, `${JSON.stringify(all, null, 2)}\n`, "utf8");
      await fs.rename(temp, file);
    } catch (err) {
      await fs.rm(temp, { force: true }).catch(() => undefined);
      throw err;
    }
  });
  writing.tail = run.catch(() => undefined);
  return run;
}
