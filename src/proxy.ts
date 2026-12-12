/**
 * Content-Security-Policy with a fresh nonce for every page request (node_modules/next/dist/docs/
 * 01-app/02-guides/content-security-policy.md). Next reads the nonce from the request's CSP header
 * while rendering and puts it on its own scripts; every page renders per request (the root layout
 * reads cookies and headers for the language, and calls connection()), so each one gets it.
 *
 * Only pages pass through here. API routes get the static API_POLICY from next.config.ts, and
 * static files, images, icons and prefetches are skipped, so a response never carries two policies.
 * The proxy only sets headers and passes the request on: it never answers, redirects or reads a body.
 */
import { NextResponse, type NextRequest } from "next/server";
import { makeNonce, pagePolicy } from "@/lib/server/csp";

const RPC_SETTING = "PUBLIC_CHAIN_RPC_URL";

export function proxy(request: NextRequest) {
  const nonce = makeNonce();
  const policy = pagePolicy({
    nonce,
    dev: process.env.NODE_ENV !== "production",
    // Read per request: the Docker image gets its settings at run time, not at build time.
    publicChainRpcUrl: process.env[RPC_SETTING],
  });

  const requestHeaders = new Headers(request.headers);
  requestHeaders.set("x-nonce", nonce);
  requestHeaders.set("Content-Security-Policy", policy);

  const response = NextResponse.next({ request: { headers: requestHeaders } });
  response.headers.set("Content-Security-Policy", policy);
  return response;
}

export const config = {
  matcher: [
    {
      // Everything but API routes, Next's static files and images, and the app's icons.
      source: "/((?!api(?:/|$)|_next/static|_next/image|favicon\\.ico|icon\\.svg|apple-icon\\.png).*)",
      missing: [
        { type: "header", key: "next-router-prefetch" },
        { type: "header", key: "purpose", value: "prefetch" },
      ],
    },
  ],
};
