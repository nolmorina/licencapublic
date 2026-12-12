/**
 * Read-only access to a TAR's smart contract. Runs in the browser and in Node.
 *
 * This is the only on-chain code in the project. The Registry deploys one precompiled contract
 * per TAR; it holds a SHA-256 checksum for every version. The contract counts versions from 0,
 * the Registry from 1, so Registry version n is getChecksum(n - 1).
 */
import { createPublicClient, getContractAddress, http, type PublicClient } from "viem";
import type { Address } from "./tar-id";
import type { Hex } from "./canonical";

export const tarAbi = [
  { type: "function", name: "getChecksum", stateMutability: "view",
    inputs: [{ name: "version_", type: "uint256" }], outputs: [{ type: "bytes32" }] },
  { type: "function", name: "totalVersions", stateMutability: "view",
    inputs: [], outputs: [{ type: "uint256" }] },
  { type: "function", name: "owner", stateMutability: "view",
    inputs: [], outputs: [{ type: "address" }] },
] as const;

export type ChainFailure =
  /** The RPC endpoint did not answer, or refused (HTTP 4xx/5xx, rate limit). Transient. */
  | "rpc_unreachable"
  /** The endpoint answered for a different chain than the TAR id names. */
  | "wrong_chain"
  /** eth_getCode found no code at the address: the TAR does not exist on this chain (as this node sees it). */
  | "no_contract"
  /** The contract reverted getChecksum: it has no such version. Only a real revert gives this. */
  | "no_such_version"
  /** Any other failure. Never an answer: callers treat it as "cannot say". */
  | "unexpected";

export class ChainError extends Error {
  constructor(public readonly failure: ChainFailure, message: string) {
    super(message);
    this.name = "ChainError";
  }
}

export interface ContractState {
  totalVersions: number;
  owner: Address;
}

export interface ChainReader {
  readonly rpcUrl: string;
  chainId(): Promise<number>;
  state(contract: Address): Promise<ContractState>;
  /** `version` is the Registry's version number, starting at 1. */
  checksum(contract: Address, version: number): Promise<Hex>;
  /** Number of transactions an account has sent (its next nonce). */
  transactionCount(account: Address): Promise<number>;
}

/**
 * Which of an account's transactions created a contract, or null if none did.
 *
 * A contract created by a plain deployment gets the address keccak256(rlp(sender, nonce)), so
 * "this wallet deployed this contract" can be checked by arithmetic: try each nonce the wallet
 * has used and see whether one gives the address. Nobody else can produce a contract at such an
 * address. This is what ties a TAR to the issuer; `owner()` alone does not, because a contract
 * written by someone else can answer `owner()` with any address it likes.
 */
const derived = new Map<string, { next: number; nonceOf: Map<string, number> }>();
const MAX_NONCES = 500_000;

export function deploymentNonce(deployer: Address, contract: Address, transactionCount: number): number | null {
  const key = deployer.toLowerCase();
  const entry = derived.get(key) ?? { next: 0, nonceOf: new Map<string, number>() };
  derived.set(key, entry);
  const upTo = Math.min(transactionCount, MAX_NONCES);
  for (; entry.next < upTo; entry.next += 1)
    entry.nonceOf.set(getContractAddress({ from: key as Address, nonce: BigInt(entry.next) }).toLowerCase(), entry.next);
  const nonce = entry.nonceOf.get(contract.toLowerCase());
  return nonce !== undefined && nonce < transactionCount ? nonce : null;
}

interface ErrorLink { name: string; message: string; code?: unknown; status?: unknown; details?: unknown; data?: unknown }

/** The error and its causes, outermost first (viem wraps the node's answer several levels deep). */
function causeChain(err: unknown): ErrorLink[] {
  const out: ErrorLink[] = [];
  let e: unknown = err;
  for (let i = 0; e && typeof e === "object" && i < 20; i += 1) {
    const o = e as Record<string, unknown>;
    out.push({ name: String(o.name ?? ""), message: String(o.message ?? ""), code: o.code, status: o.status, details: o.details, data: o.data });
    e = o.cause;
  }
  if (out.length === 0) out.push({ name: "", message: String(err) });
  return out;
}

/** Rate-limit and capacity answers of a JSON-RPC node: transient, like a node that is down. */
const BUSY_CODES = new Set([429, -32005 /* limit exceeded */, -32002 /* resource unavailable */]);
const NETWORK_TEXT = /HttpRequestError|TimeoutError|fetch failed|Failed to fetch|ECONNREFUSED|ECONNRESET|socket hang up|timed out|NetworkError|Load failed/i;
const BUSY_TEXT = /rate limit|too many requests|limit exceeded|capacity exceeded/i;

/**
 * True only for a REAL revert of the call: the node said "execution reverted" (viem's
 * ExecutionRevertedError, JSON-RPC code 3), or the revert data decoded as Error(string) or Panic,
 * or the reason is the contract's own "version does not exist". A -32603 "Internal error" is also
 * wrapped by viem as ContractFunctionRevertedError, but it is not a revert and is not counted.
 */
function isRevert(links: ErrorLink[]): boolean {
  return links.some((l) =>
    l.name === "ExecutionRevertedError"
    || l.code === 3
    || (l.name === "ContractFunctionRevertedError" && typeof (l.data as { errorName?: unknown } | undefined)?.errorName === "string")
    || (typeof l.details === "string" && /execution reverted|version does not exist|\bPanic\b/i.test(l.details)));
}

/** The node answered a call with empty data ("0x"): a missing contract, or a node that is behind or broken. */
function isZeroData(links: ErrorLink[]): boolean {
  return links.some((l) => l.name === "ContractFunctionZeroDataError" || l.name === "AbiDecodingZeroDataError");
}

/**
 * Reduce an RPC failure to a ChainFailure. Only definitive answers become `no_such_version` (a real
 * revert, and only for getChecksum: `revertMeans`); transport failures, HTTP errors (4xx such as
 * 403 and 429 as well as 5xx) and rate limits are `rpc_unreachable`; anything else, including an
 * empty answer ("returned no data"), is `unexpected`. `no_contract` is decided only from getCode
 * (see `assertContract`), never from an empty call result. Callers treat `unexpected` and
 * `rpc_unreachable` as "cannot say", never as "does not exist".
 */
function classify(err: unknown, revertMeans: "no_such_version" | "unexpected" = "unexpected"): ChainError {
  if (err instanceof ChainError) return err;
  const links = causeChain(err);
  const status = links.map((l) => l.status).find((s): s is number => typeof s === "number");
  const text = links.map((l) => `${l.name} ${l.message}`).join(" | ");
  if ((status !== undefined && status >= 400) || links.some((l) => typeof l.code === "number" && BUSY_CODES.has(l.code))
    || links.some((l) => l.name === "LimitExceededRpcError") || BUSY_TEXT.test(text))
    return new ChainError("rpc_unreachable", "The blockchain node did not answer, or refused to (busy or rate-limited)");
  if (isRevert(links))
    return revertMeans === "no_such_version"
      ? new ChainError("no_such_version", "The contract has no such version")
      : new ChainError("unexpected", "The contract refused the call");
  if (NETWORK_TEXT.test(text))
    return new ChainError("rpc_unreachable", "The blockchain node did not answer");
  return new ChainError("unexpected", "Unexpected answer from the blockchain node");
}

/**
 * A read of one block's hash (the server's "chain epoch", src/lib/server/service.ts `chainEpoch`).
 * Kept apart from ChainReader so the verifiers' fakes need not implement it.
 */
export interface BlockReader {
  /**
   * The hash of block `number`, or null when the node answers that it has no such block (a chain
   * that has not reached it). Any failure of the node is a ChainError as `classify` decides
   * (`rpc_unreachable` or `unexpected`), never null.
   */
  blockHash(number: number): Promise<Hex | null>;
}

const BLOCK_HASH = /^0x[0-9a-f]{64}$/;

export function createChainReader(rpcUrl: string): ChainReader & BlockReader {
  const client: PublicClient = createPublicClient({
    transport: http(rpcUrl, { timeout: 15_000, retryCount: 1 }),
  });

  /**
   * `no_contract` is decided here, from eth_getCode, and nowhere else. One node cannot tell a
   * missing contract from one it has not caught up with; that limit is accepted for verdicts, and
   * the server never registers anything on the strength of it (see `ensureProfile`).
   */
  async function assertContract(contract: Address) {
    let code: string | undefined;
    try {
      code = await client.getCode({ address: contract });
    } catch (err) {
      throw classify(err);
    }
    if (!code || code === "0x") throw new ChainError("no_contract", "No contract at this address");
  }

  /** A call failed: an empty answer is `no_contract` only if getCode agrees; otherwise `unexpected`. */
  async function callFailure(err: unknown, contract: Address, revertMeans: "no_such_version" | "unexpected"): Promise<ChainError> {
    const classified = classify(err, revertMeans);
    if (classified.failure === "unexpected" && isZeroData(causeChain(err))) {
      await assertContract(contract); // throws no_contract, or the node's own failure
      return new ChainError("unexpected", "The contract returned no data");
    }
    return classified;
  }

  return {
    rpcUrl,
    async chainId() {
      try {
        return await client.getChainId();
      } catch (err) {
        throw classify(err);
      }
    },
    async state(contract) {
      await assertContract(contract);
      try {
        const [total, owner] = await Promise.all([
          client.readContract({ address: contract, abi: tarAbi, functionName: "totalVersions" }),
          client.readContract({ address: contract, abi: tarAbi, functionName: "owner" }),
        ]);
        return { totalVersions: Number(total), owner: owner.toLowerCase() as Address };
      } catch (err) {
        // The code was just seen, so an empty answer or a revert here is not "no contract".
        throw classify(err);
      }
    },
    async transactionCount(account) {
      try {
        return await client.getTransactionCount({ address: account });
      } catch (err) {
        throw classify(err);
      }
    },
    async checksum(contract, version) {
      if (!Number.isInteger(version) || version < 1)
        throw new ChainError("no_such_version", "Versions start at 1");
      try {
        const value = await client.readContract({
          address: contract, abi: tarAbi, functionName: "getChecksum", args: [BigInt(version - 1)],
        });
        return value.toLowerCase() as Hex;
      } catch (err) {
        // Only a real revert means the version is not there; a busy, broken or lagging node is
        // `rpc_unreachable` or `unexpected`, never an answer.
        throw await callFailure(err, contract, "no_such_version");
      }
    },
    async blockHash(number) {
      if (!Number.isSafeInteger(number) || number < 0) throw new ChainError("unexpected", "Not a block number");
      let block: unknown;
      try {
        block = await client.request({ method: "eth_getBlockByNumber", params: [`0x${number.toString(16)}`, false] });
      } catch (err) {
        throw classify(err);
      }
      // JSON-RPC answers null for a block the chain has not reached: the one definitive "none".
      if (block === null) return null;
      const b = (block && typeof block === "object" ? block : {}) as { hash?: unknown; number?: unknown };
      const hash = typeof b.hash === "string" ? b.hash.toLowerCase() : "";
      // Anything else (no hash, a pending block, another block than asked for) is a broken answer.
      if (!BLOCK_HASH.test(hash) || typeof b.number !== "string" || !/^0x[0-9a-f]{1,16}$/i.test(b.number) || Number(BigInt(b.number)) !== number)
        throw new ChainError("unexpected", "Unexpected answer from the blockchain node");
      return hash as Hex;
    },
  };
}
