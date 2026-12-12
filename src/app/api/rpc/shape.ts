/**
 * The exact JSON-RPC calls the chain relay (./route.ts) forwards: the shapes the verifiers send and
 * nothing else. Not a route file: Next serves only route.ts from this folder.
 *
 * Who calls the relay, and with what (checked 2026-11-25):
 *  - the browser and the server, through `createChainReader` (src/lib/registry/chain.ts, viem 2.58):
 *      eth_chainId             no params (viem omits the key)
 *      eth_getCode             [address, "latest"]
 *      eth_getTransactionCount [address, "latest"]
 *      eth_call                [{ data, to }, "latest"]   (no `from`, no state override, no batching)
 *  - the iPhone app, through `RPCChainReader` (ios/LicencaKit/.../Chain/ChainReader.swift): the same
 *    four, with params [] for eth_chainId and { to, data } for eth_call.
 *  - eth_blockNumber [] is sent by the integration tests only; it is harmless and kept.
 *
 * Every forwarded request is rebuilt from validated parts. In particular eth_call never carries a
 * third parameter (a state override would let a caller run its own bytecode on the node), never a
 * missing `to` (a call without `to` runs `data` as init code), and its `data` is a short call.
 */

export type RelayMethod = "eth_call" | "eth_chainId" | "eth_getCode" | "eth_blockNumber" | "eth_getTransactionCount";

export interface RelayCall {
  method: RelayMethod;
  params: unknown[];
}

const METHODS = new Set<string>(["eth_call", "eth_chainId", "eth_getCode", "eth_blockNumber", "eth_getTransactionCount"]);
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
/** A 4-byte selector and at most four 32-byte words: every TAR read is a selector and at most one. */
const CALL_DATA = /^0x(?:[0-9a-fA-F]{2}){4,132}$/;
const BLOCK_TAGS = new Set(["latest"]);

export function isRelayMethod(method: string): method is RelayMethod {
  return METHODS.has(method);
}

function exactKeys(o: Record<string, unknown>, keys: readonly string[]): boolean {
  const own = Object.keys(o);
  return own.length === keys.length && keys.every((k) => Object.prototype.hasOwnProperty.call(o, k));
}

const isBlockTag = (v: unknown): v is string => typeof v === "string" && BLOCK_TAGS.has(v);
const isAddress = (v: unknown): v is string => typeof v === "string" && ADDRESS.test(v);

/**
 * The params to forward for an allowed method, rebuilt from validated parts; null when the call is
 * not one of the shapes above (the relay then answers -32602 and forwards nothing).
 */
export function relayParams(method: RelayMethod, params: unknown): unknown[] | null {
  const p = params === undefined ? [] : params;
  if (!Array.isArray(p)) return null;
  switch (method) {
    case "eth_chainId":
    case "eth_blockNumber":
      return p.length === 0 ? [] : null;
    case "eth_getCode":
    case "eth_getTransactionCount":
      return p.length === 2 && isAddress(p[0]) && isBlockTag(p[1]) ? [p[0], p[1]] : null;
    case "eth_call": {
      if (p.length !== 2 || !isBlockTag(p[1])) return null;
      const tx = p[0];
      if (!tx || typeof tx !== "object" || Array.isArray(tx) || Object.getPrototypeOf(tx) !== Object.prototype) return null;
      const o = tx as Record<string, unknown>;
      if (!exactKeys(o, ["to", "data"]) || !isAddress(o.to) || typeof o.data !== "string" || !CALL_DATA.test(o.data)) return null;
      return [{ to: o.to, data: o.data }, p[1]];
    }
  }
}

/** A JSON-RPC id worth echoing: a safe integer, a short string, or null. */
export function relayId(id: unknown): number | string | null | undefined {
  if (id === undefined || id === null) return null;
  if (typeof id === "number" && Number.isSafeInteger(id)) return id;
  if (typeof id === "string" && id.length <= 64) return id;
  return undefined;
}
