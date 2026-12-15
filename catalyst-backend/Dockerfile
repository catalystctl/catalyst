# Catalyst Backend - Multi-stage Dockerfile
# Base image is pinned by digest; NODE_IMAGE can be overridden only for a
# local smoke build on hosts whose sandbox cannot unpack setgid dirs.
ARG NODE_IMAGE=node:22-alpine@sha256:2dcba0c1231f6aeb65339ab6c76a46f4c1e5f697de5a48243abdcbf50edbc498
# Stage 1: Builder - installs all deps, generates Prisma client, compiles TypeScript
FROM ${NODE_IMAGE} AS builder

# Enable pnpm via corepack. Pinned to v10: pnpm 12 changed `deploy
# --legacy` internals and the deploy-tree verification below fails with it.
# CI uses the separately pinned pnpm@12.29.0; the images intentionally stay on
# the pinned v10 line until the deploy flow supports pnpm 12.
RUN corepack enable && corepack prepare pnpm@10.34.5 --activate

WORKDIR /app

# Install build dependencies (needed for native modules like ssh2)
RUN apk add --no-cache python3 make g++

# Create a minimal monorepo root so pnpm can resolve workspace dependencies.
# The root pnpm-lock.yaml + .npmrc + pnpm-workspace.yaml drive the install,
# but only the backend workspace is materialised in the image.
# The synthesized root manifest is derived from the real root package.json:
# pnpm --frozen-lockfile rejects specifier drift, and a hardcoded copy of
# the devDeps went stale once already (#266 renamed the typescript aliases).
COPY pnpm-lock.yaml .npmrc ./
COPY pnpm-workspace.yaml ./
COPY package.json /tmp/root-package.json
RUN node -e "const fs=require('fs');const p=require('/tmp/root-package.json');fs.writeFileSync('package.json',JSON.stringify({name:p.name,private:true,devDependencies:p.devDependencies}))"

# Copy backend manifest first for dependency-layer caching
COPY catalyst-backend/package.json ./catalyst-backend/
COPY catalyst-backend/tsconfig.json ./catalyst-backend/

# Install all dependencies (including devDeps needed for prisma generate and tsc)
RUN pnpm install --frozen-lockfile

# Copy backend source, Prisma schema, and build scripts (post-tsc ESM fixer)
COPY catalyst-backend/src ./catalyst-backend/src
COPY catalyst-backend/prisma ./catalyst-backend/prisma
COPY catalyst-backend/scripts ./catalyst-backend/scripts

# Generate Prisma Client
WORKDIR /app/catalyst-backend
RUN npx prisma generate --config prisma/prisma.config.ts

# Compile TypeScript to JavaScript
RUN pnpm run build

# ---------------------------------------------------------------------------
# Portable production package
#
# With node-linker=hoisted + shamefully-hoist=true, packages live under the
# monorepo-root /app/node_modules as symlinks into .pnpm. The previous runtime
# stage only copied /app/catalyst-backend/node_modules to /app/node_modules.
# Those relative symlinks then pointed at /node_modules/.pnpm/… (one level
# above /app) and every import failed with:
#
#   Error [ERR_MODULE_NOT_FOUND]: Cannot find package 'dotenv'
#
# (GitHub issue #206 — one-liner install, catalyst-backend crash loop.)
#
# `pnpm deploy --prod --legacy` builds a self-contained deploy directory with
# a working node_modules tree (symlinks resolve inside the deploy dir).
#
# pnpm 10's legacy deploy disables lockfile reads when nodeLinker=hoisted:
#   useLockfile = opts.nodeLinker !== "hoisted"
# The workspace uses the hoisted linker, so the deploy used to resolve the
# manifest ranges again and could ship newer patch releases than pnpm-lock.yaml
# (issue #380). Override the linker for this command only so the deploy uses
# the frozen lockfile while the rest of the workspace stays hoisted.
# ---------------------------------------------------------------------------
WORKDIR /app
# pnpm 10 (pinned for the legacy deploy flow) enforces workspace
# minimumReleaseAge but lacks pnpm 12's version-specific
# minimumReleaseAgeExclude; CI has already validated the frozen lockfile under
# the cooldown, so the deploy step opts out on this legacy pnpm only.
RUN CI=true pnpm --filter catalyst-backend deploy --prod --legacy \
    --config.node-linker=isolated \
    --config.minimumReleaseAge=0 /app/deploy

# Use the compiled dist (and not the TypeScript sources pnpm deploy copies).
RUN rm -rf /app/deploy/dist /app/deploy/src \
 && cp -a /app/catalyst-backend/dist /app/deploy/dist \
 && find /app/deploy/dist -name '*.map' -delete

# Prisma generate writes the engine cache under the builder's .pnpm store.
# Re-materialise it next to @prisma/client and at the deploy root so both
# Node resolution paths work at runtime.
RUN set -eu; \
    ENGINE_DIR="$(find /app/node_modules -path '*/.prisma/client' -type d 2>/dev/null | head -1)"; \
    echo "Prisma engine dir: ${ENGINE_DIR:-MISSING}"; \
    if [ -z "${ENGINE_DIR}" ] || [ ! -d "${ENGINE_DIR}" ]; then \
      echo "ERROR: prisma generate did not produce a .prisma/client cache"; \
      exit 1; \
    fi; \
    CLIENT_PKG="$(find /app/deploy/node_modules -path '*/@prisma/client/package.json' 2>/dev/null | head -1 | xargs -r dirname)"; \
    echo "Deploy @prisma/client: ${CLIENT_PKG:-MISSING}"; \
    if [ -z "${CLIENT_PKG}" ] || [ ! -d "${CLIENT_PKG}" ]; then \
      echo "ERROR: @prisma/client missing from deploy tree"; \
      exit 1; \
    fi; \
    mkdir -p "$(dirname "${CLIENT_PKG}")/.prisma" /app/deploy/node_modules/.prisma; \
    cp -aL "${ENGINE_DIR}/." "$(dirname "${CLIENT_PKG}")/.prisma/client/"; \
    cp -aL "${ENGINE_DIR}/." /app/deploy/node_modules/.prisma/client/

# Fail the image build if any installed production package differs from the
# backend's locked production graph. The check is repeated in the final stage
# so the exact node_modules shipped to users is verified before publishing.
RUN node /app/catalyst-backend/scripts/verify-locked-dependencies.mjs \
    --lockfile /app/pnpm-lock.yaml \
    --modules /app/deploy/node_modules \
    --manifest /app/deploy/package.json \
    --importer catalyst-backend

# Verify the deploy tree can resolve the packages that issue #206 crashed on,
# plus the Prisma CLI used by docker-entrypoint.sh for migrate deploy.
RUN set -eu; \
    cd /app/deploy; \
    node -e "import('dotenv').then(() => console.log('dotenv ok'))"; \
    node -e "import('fastify').then(() => console.log('fastify ok'))"; \
    node -e "import('@prisma/client').then((m) => { if (typeof m.PrismaClient !== 'function') process.exit(1); console.log('prisma client ok'); })"; \
    if [ -x ./node_modules/.bin/prisma ]; then \
      ./node_modules/.bin/prisma --version; \
    elif [ -f ./node_modules/prisma/build/index.js ]; then \
      node ./node_modules/prisma/build/index.js --version; \
    else \
      echo "ERROR: prisma CLI missing from production deploy tree"; \
      exit 1; \
    fi; \
    test -f ./dist/start.js; \
    test -f ./dist/index.js; \
    test -f ./dist/db.js; \
    test -d ./prisma; \
    du -sh ./node_modules

FROM ${NODE_IMAGE}

# curl: healthcheck. docker-cli + compose: panel Update button talks to the
# mounted docker.sock. su-exec: drop root after joining the socket group.
# bzip2: plugin .bz2 twin generation (e.g. fastdl-sync marketplace plugin).
#
# C8 trade-off (documented, not accidental): the docker CLI ships in the default
# image even though the default stack never mounts docker.sock, because the
# opt-in auto-update overlay runs the same published image. The socket itself is
# only mounted by that overlay; the host-update service overlay is the narrower
# alternative. Removing the CLI would require publishing a second image variant.
RUN apk add --no-cache curl docker-cli docker-cli-compose su-exec bzip2

WORKDIR /app

# Copy the self-contained deploy package (package.json, dist, prisma, node_modules)
COPY --from=builder /app/deploy/package.json ./package.json
COPY --from=builder /app/deploy/node_modules ./node_modules
COPY --from=builder /app/deploy/dist ./dist
COPY --from=builder /app/deploy/prisma ./prisma
COPY --from=builder /app/catalyst-backend/tsconfig.json ./tsconfig.json

# Verify the exact runtime tree, not just the builder's staging directory.
# These files are only build inputs and are removed in the same layer.
COPY pnpm-lock.yaml /tmp/pnpm-lock.yaml
COPY --from=builder /app/catalyst-backend/scripts/verify-locked-dependencies.mjs /tmp/verify-locked-dependencies.mjs
RUN node /tmp/verify-locked-dependencies.mjs \
    --lockfile /tmp/pnpm-lock.yaml \
    --modules /app/node_modules \
    --manifest /app/package.json \
    --importer catalyst-backend \
 && rm -f /tmp/pnpm-lock.yaml /tmp/verify-locked-dependencies.mjs

# Copy deploy script
COPY scripts/deploy-agent.sh /scripts/deploy-agent.sh

# Create non-root user
RUN addgroup -S catalyst && adduser -S catalyst -G catalyst

# Copy entrypoint
COPY catalyst-backend/docker-entrypoint.sh /docker-entrypoint.sh
RUN chmod +x /docker-entrypoint.sh

# Create data directories
RUN mkdir -p /var/lib/catalyst/servers \
             /var/lib/catalyst/backups \
             /var/lib/catalyst/plugins \
             /var/lib/catalyst/panel \
             /tmp/catalyst-backup-stream \
             /tmp/catalyst-backup-transfer && \
    chown -R catalyst:catalyst /var/lib/catalyst /tmp/catalyst-backup-stream /tmp/catalyst-backup-transfer

# Make local bins (prisma) resolvable without relying on npx network fetches
ENV PATH="/app/node_modules/.bin:${PATH}"

# Label for GHCR consumers / one-liner install (issue #206 packaging fix)
LABEL org.opencontainers.image.source="https://github.com/catalystctl/catalyst" \
      org.opencontainers.image.description="Catalyst backend API (pnpm deploy production tree)" \
      org.opencontainers.image.licenses="MIT"

# Stay root so the entrypoint can join docker.sock's group, then su-exec to 'catalyst'.
# IAC:docker-root-user is intentional here - entrypoint drops privileges immediately after chown/docker group join.
# Hadolint/Checkov: allow root in final stage for docker.sock handling.
# sphinx:ignore iac:docker-root-user - entrypoint su-exec's to catalyst
# Expose port (SFTP is served by the node agent on 2022, not by the backend).
# PORT is the container-internal listen port; the compose stack renders the
# frontend nginx upstream and the healthcheck from the same value.
EXPOSE 3000

# Set production environment
ENV NODE_ENV=production
ENV PORT=3000

ENTRYPOINT ["/docker-entrypoint.sh"]
CMD ["node", "dist/start.js"]
