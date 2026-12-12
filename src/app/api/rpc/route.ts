/**
 * Read-only relay to the chain's RPC endpoint.
 *
 * The browser does the verification itself: it builds the eth_call, and it compares the answer.
 * This relay exists only so that a phone on the same network can reach a chain that listens on
 * the developer's localhost. It forwards the exact call shapes the verifiers send (./shape.ts) and
 * nothing else: five read methods, each with its params rebuilt from validated parts, so neither a
 * state override nor a call without `to` nor any other key reaches the node. When
 * PUBLIC_CHAIN_RPC_URL is set (a testnet), browsers skip this relay and call the node directly.
 *
 * Like the office API it answers only when addressed by a name it knows (this machine's names or the
 * host of PUBLIC_BASE_URL, so a phone on the LAN still works); a page that points its own domain at
 * this server (DNS rebinding) gets 403, and so does a browser write from another site's page.
 *
 * One client may send PUBLIC_LIMITS.relay calls a minute (generous: a verification makes a dozen);
 * beyond that 429 `rate_limited` with Retry-After, which the verifier reads as a node that refused
 * (`rpc_unreachable`, verdict `unverifiable`), never as an answer.
 */
import { serverConfig } from "@/lib/config";
import { limitPublic } from "@/lib/server/auth/limits";
import { BodyTooLargeError, denyForeignCaller, json, readBodyText } from "@/lib/server/http";
import { isRelayMethod, relayId, relayParams } from "./shape";

const MAX_BODY = 4_096;

interface RpcCall { jsonrpc: "2.0"; id?: unknown; method: string; params?: unknown }

function isCall(v: unknown): v is RpcCall {
  if (!v || typeof v !== "object" || Array.isArray(v)) return false;
  const o = v as Record<string, unknown>;
  return o.jsonrpc === "2.0" && typeof o.method === "string" && (o.params === undefined || Array.isArray(o.params));
}

export async function POST(request: Request) {
  const foreign = denyForeignCaller(request);
  if (foreign) return foreign;
  const limited = limitPublic(request, "relay");
  if (limited) return limited;
  let call: unknown;
  try {
    // Read as a stream and stopped at the cap, with or without Content-Length.
    call = JSON.parse(await readBodyText(request, MAX_BODY));
  } catch (err) {
    return json({ error: "invalid_input" }, err instanceof BodyTooLargeError ? 413 : 400);
  }
  if (!isCall(call)) return json({ error: "invalid_input" }, 400);
  const id = relayId(call.id);
  if (id === undefined) return json({ error: "invalid_input" }, 400);
  if (!isRelayMethod(call.method))
    return json({ jsonrpc: "2.0", id, error: { code: -32601, message: "Method not allowed by this relay" } });
  const params = relayParams(call.method, call.params);
  if (params === null)
    return json({ jsonrpc: "2.0", id, error: { code: -32602, message: "Params not allowed by this relay" } });

  try {
    const upstream = await fetch(serverConfig().chainRpcUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: id ?? 1, method: call.method, params }),
      cache: "no-store",
      signal: AbortSignal.timeout(15_000),
    });
    return new Response(await upstream.text(), {
      status: upstream.ok ? 200 : 502,
      headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
    });
  } catch {
    return json({ error: "chain_unreachable" }, 503);
  }
}
