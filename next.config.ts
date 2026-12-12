import type { NextConfig } from "next";

import { API_POLICY } from "./src/lib/server/csp";

/**
 * Content-Security-Policy is split by kind of response so that no response carries two (browsers
 * enforce the intersection of all policies they receive):
 * - pages: a full policy with a per-request nonce, set by `src/proxy.ts` (built in src/lib/server/csp.ts);
 * - API routes (/api/*): the strict static API_POLICY below; they are never documents;
 * - static files, icons and prefetches: none, as Next's CSP guide recommends.
 * The other security headers go on every response.
 */
const securityHeaders = [
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "X-Frame-Options", value: "DENY" },
  { key: "Referrer-Policy", value: "same-origin" },
  { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=()" },
];

const nextConfig: NextConfig = {
  // The Docker image (Dockerfile) builds with NEXT_OUTPUT=standalone: a self-contained server.js
  // with only the traced node_modules. A normal `npm run build && npm start` is unchanged.
  output: process.env.NEXT_OUTPUT === "standalone" ? "standalone" : undefined,
  devIndicators: false,
  poweredByHeader: false,
  async headers() {
    return [
      { source: "/:path*", headers: securityHeaders },
      { source: "/api/:path*", headers: [{ key: "Content-Security-Policy", value: API_POLICY }] },
    ];
  },
  turbopack: {
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
};

export default nextConfig;
