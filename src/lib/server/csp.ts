/**
 * Content-Security-Policy texts. Pure functions, no I/O: `src/proxy.ts` calls `pagePolicy` once per
 * page request with a fresh nonce, and `next.config.ts` sends `API_POLICY` on `/api/*`.
 *
 * Why each source is there:
 * - script-src: 'self' + the request's nonce + 'strict-dynamic'. Next reads the nonce from the
 *   request's CSP header and puts it on its own scripts (framework, page chunks, the inline flight
 *   data). 'strict-dynamic' lets those scripts load the chunks they import. No 'unsafe-inline'.
 *   'unsafe-eval' only outside production: React uses eval in development to rebuild server error
 *   stacks; neither React nor Next uses it in production.
 * - style-src 'unsafe-inline': React `style={...}` attributes (Base UI positions popups with them,
 *   and a few of our components set them) cannot carry a nonce, and next/font injects a <style>.
 *   A nonce in style-src would make browsers ignore 'unsafe-inline', so there is none.
 * - font-src 'self': next/font/google downloads the fonts at build time and serves them from
 *   /_next/static/media on this origin; nothing is fetched from Google at run time.
 * - img-src data: blob: the QR codes are data: URLs; downloads use blob: URLs.
 * - connect-src: the app's own API and /api/rpc relay, plus the origin of PUBLIC_CHAIN_RPC_URL when
 *   that is set (the browser then reads the chain from that node directly).
 * - No upgrade-insecure-requests: the local demo, the LAN phone demo (`npm run start:lan`) and the
 *   local chain are plain http, and upgrading them would break every request.
 * Workers, manifests and frames are not used; default-src 'self' covers them.
 */

/** The strict policy for API responses: they are data, never documents that may run or embed anything. */
export const API_POLICY = "default-src 'none'; frame-ancestors 'none'";

/** A nonce as the proxy makes it: base64 of random bytes. Anything else is refused, never embedded. */
const NONCE = /^[A-Za-z0-9+/]{16,}={0,2}$/;

/** A fresh nonce: 16 random bytes, base64. */
export function makeNonce(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}

/**
 * The origin of PUBLIC_CHAIN_RPC_URL, or null when it is empty or not a plain http(s) URL. Only the
 * serialised origin (scheme://host[:port]) is returned, which cannot hold a space, quote or `;`, so a
 * malformed setting can never add a directive or a source.
 */
export function rpcOrigin(setting: string | undefined): string | null {
  const value = (setting ?? "").trim();
  if (!value) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  if (url.username || url.password) return null;
  const origin = url.origin;
  if (!/^https?:\/\/[A-Za-z0-9.\-[\]:]+$/.test(origin)) return null;
  return origin;
}

export interface PagePolicyInput {
  nonce: string;
  /** True outside production (`next dev`): adds 'unsafe-eval' to script-src. */
  dev: boolean;
  /** The raw PUBLIC_CHAIN_RPC_URL setting (may be empty or malformed). */
  publicChainRpcUrl?: string;
}

/** The policy for one page response. Throws on a malformed nonce (a programming error). */
export function pagePolicy({ nonce, dev, publicChainRpcUrl }: PagePolicyInput): string {
  if (!NONCE.test(nonce)) throw new Error("CSP nonce is malformed");
  const rpc = rpcOrigin(publicChainRpcUrl);
  const directives = [
    "default-src 'self'",
    `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'${dev ? " 'unsafe-eval'" : ""}`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self'",
    `connect-src 'self'${rpc ? ` ${rpc}` : ""}`,
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ];
  return directives.join("; ");
}
