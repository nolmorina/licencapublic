/**
 * TAR id handling.
 *
 * A TAR id is `urn:tar:eip155.<chain>:<contract>`. Registry v0.0.5 returns the contract address
 * without `0x`, v0.0.6 and later with it, and the Registry looks ids up as exact strings. So an id is
 * stored and sent exactly as the Registry returned it, and parsed only to learn the chain id and
 * the contract address.
 */
const TAR_ID = /^urn:tar:eip155\.(\d+):(?:0x)?([0-9a-fA-F]{40})$/;

export type Address = `0x${string}`;

export interface ParsedTarId {
  chainId: number;
  /** Lower-case, 0x-prefixed contract address. */
  contract: Address;
}

export function parseTarId(id: string): ParsedTarId {
  const m = TAR_ID.exec(id);
  if (!m) throw new Error(`Not a TAR id: ${id}`);
  return { chainId: Number(m[1]), contract: `0x${m[2].toLowerCase()}` as Address };
}

export function isTarId(id: unknown): id is string {
  return typeof id === "string" && TAR_ID.test(id);
}

/** True when two ids name the same contract on the same chain, whatever their spelling. */
export function sameTar(a: string, b: string): boolean {
  if (!isTarId(a) || !isTarId(b)) return false;
  const pa = parseTarId(a);
  const pb = parseTarId(b);
  return pa.chainId === pb.chainId && pa.contract === pb.contract;
}

/**
 * The spellings a Registry might use for the same TAR (with and without `0x`, lower case).
 * Used only when a lookup by the exact id fails, e.g. an id typed by hand or produced by a
 * Registry of another version.
 */
export function tarIdSpellings(id: string): string[] {
  const { chainId, contract } = parseTarId(id);
  const bare = contract.slice(2);
  const forms = [id, `urn:tar:eip155.${chainId}:${bare}`, `urn:tar:eip155.${chainId}:0x${bare}`];
  return [...new Set(forms)];
}
