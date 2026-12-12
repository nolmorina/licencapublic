// The only way to the local chain (anvil) from the host: a tiny HTTP relay published on
// 127.0.0.1:28545 in place of anvil's own port (registry/docker-compose.yml, service "chain-guard").
//
// Why: anvil unlocks its test accounts (the chambers' local wallets among them) and serves
// anvil_setCode, anvil_impersonateAccount and the like. CORS limits only what a page can READ over
// HTTP; WebSockets on anvil's port accept any Origin. So any web page open in the operator's
// browser could open ws://127.0.0.1:28545 and send transactions as a chamber, or rewrite a licence
// contract. This relay therefore:
//   - refuses every WebSocket upgrade (nothing in this project uses one);
//   - refuses a request that carries an Origin header, unless it is the local explorer's page;
//   - refuses a Host other than localhost / 127.0.0.1 (DNS rebinding).
// Programs (the app server, host scripts, tests, cast) send no Origin and pass unchanged. Services
// inside the compose network (the Registries, the app container) talk to anvil directly.
//
// No dependencies: Node's own http module. Settings come from the environment.
import http from "node:http";

const PORT = Number(process.env.GUARD_PORT ?? 8545);
const UPSTREAM = new URL(process.env.GUARD_UPSTREAM ?? "http://ethereum:8545");
const ALLOWED_ORIGINS = new Set((process.env.GUARD_ALLOWED_ORIGINS ?? "").split(/[\s,;]+/).filter(Boolean));
const ALLOWED_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

function hostOf(header) {
  if (!header) return "";
  const h = header.toLowerCase();
  if (h.startsWith("[")) return h.slice(0, h.indexOf("]") + 1);
  return h.split(":")[0];
}

function refusal(req) {
  if (!ALLOWED_HOSTS.has(hostOf(req.headers.host))) return "host not allowed";
  const origin = req.headers.origin;
  if (origin !== undefined && !ALLOWED_ORIGINS.has(origin)) return "origin not allowed";
  return null;
}

const server = http.createServer((req, res) => {
  const why = refusal(req);
  if (why) {
    res.writeHead(403, { "Content-Type": "text/plain" }).end(`Forbidden: ${why}\n`);
    return;
  }
  const upstream = http.request(
    {
      protocol: UPSTREAM.protocol, hostname: UPSTREAM.hostname, port: UPSTREAM.port, method: req.method,
      path: req.url, headers: { ...req.headers, host: UPSTREAM.host },
    },
    (up) => {
      res.writeHead(up.statusCode ?? 502, up.headers);
      up.pipe(res);
    },
  );
  upstream.on("error", () => {
    if (!res.headersSent) res.writeHead(502, { "Content-Type": "text/plain" });
    res.end("Bad gateway\n");
  });
  req.pipe(upstream);
});

// A WebSocket handshake arrives as an "upgrade" event: never forwarded.
server.on("upgrade", (_req, socket) => {
  socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`chain-guard: :${PORT} -> ${UPSTREAM.origin}; origins allowed: ${[...ALLOWED_ORIGINS].join(", ") || "none"}`);
});
