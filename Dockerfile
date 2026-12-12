# Licenca: the Next.js app as a production image.
#
# Built and run by the `app` service of registry/docker-compose.yml (profile "app"):
#   docker compose --env-file .env -f registry/docker-compose.yml --profile app up -d --build
#
# Nothing secret is baked in: .env, data/ and keys are excluded by .dockerignore. The app reads its
# settings from the environment at run time (src/lib/config.ts), and keeps data/state.json in
# /app/data, which compose bind-mounts from the project's data/ folder.

# Node 24 LTS ("Krypton", maintained until April 2028). Next.js 16 needs 20.9 or later. Pinned by
# tag and digest so a rebuild gets the same base.
ARG NODE_IMAGE=node:24.22.3-bookworm-slim@sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530

# --- 1. Dependencies (cached until package.json or the lockfile changes) ------------------------
FROM ${NODE_IMAGE} AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN --mount=type=cache,target=/root/.npm npm ci --no-audit --no-fund

# --- 2. Build -------------------------------------------------------------------------------------
FROM ${NODE_IMAGE} AS build
WORKDIR /app
ENV NEXT_TELEMETRY_DISABLED=1
COPY --from=deps /app/node_modules ./node_modules
COPY . .
# NEXT_OUTPUT=standalone switches next.config.ts to `output: "standalone"` for this build only, so
# `npm run build && npm start` on a developer's machine is unchanged.
RUN NEXT_OUTPUT=standalone npm run build
# The seed script, bundled into one plain JavaScript file so the image can seed without tsx.
RUN node_modules/.bin/esbuild scripts/seed.ts --bundle --platform=node --target=node24 \
      --format=esm --outfile=dist/seed.mjs --log-level=warning
# The staff script (`staff:init`, `staff:reset`), bundled the same way with the pg driver inside.
# CommonJS, not ESM: pg is CommonJS and require()s Node's own modules, which an ESM bundle cannot.
RUN node_modules/.bin/esbuild scripts/staff.ts --bundle --platform=node --target=node24 \
      --format=cjs --outfile=dist/staff.cjs --log-level=warning

# --- 3. Runtime -----------------------------------------------------------------------------------
FROM ${NODE_IMAGE} AS runtime
WORKDIR /app
ENV NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1 \
    PORT=3000 \
    HOSTNAME=0.0.0.0
# The standalone server with only the traced node_modules, plus the static files it serves.
COPY --from=build --chown=node:node /app/.next/standalone ./
COPY --from=build --chown=node:node /app/.next/static ./.next/static
COPY --from=build --chown=node:node /app/public ./public
COPY --from=build --chown=node:node /app/dist/seed.mjs ./scripts/seed.mjs
COPY --from=build --chown=node:node /app/dist/staff.cjs ./scripts/staff.cjs
# Where state.json lives. Compose mounts the project's data/ here; without a mount it stays in the
# container.
RUN mkdir -p /app/data && chown node:node /app/data
# The image's own unprivileged user (uid 1000).
USER node
EXPOSE 3000
HEALTHCHECK --interval=10s --timeout=5s --start-period=20s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:3000/api/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
CMD ["node", "server.js"]
