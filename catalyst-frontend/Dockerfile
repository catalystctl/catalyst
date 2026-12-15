# Catalyst Frontend — build stage + unprivileged nginx runtime.
# The runtime image is the non-root nginxinc/nginx-unprivileged variant
# (uid 101, listens on 8080, pid/temp dirs under /tmp) so the web-facing
# frontend never holds root inside the container.
# NODE_IMAGE is pinned by digest; overridable only for a local smoke build on
# hosts whose sandbox cannot unpack setgid dirs.
ARG NODE_IMAGE=node:22-alpine@sha256:2dcba0c1231f6aeb65339ab6c76a46f4c1e5f697de5a48243abdcbf50edbc498
FROM ${NODE_IMAGE} AS build

# Enable pnpm via corepack. Pinned to v10 to match the backend image and
# keep image builds deterministic (never float on pnpm@latest). pnpm 12
# breaks `pnpm deploy --legacy` in the backend image, so both images stay on
# the same pinned major while CI uses the explicit pnpm@12.29.0 pin.
RUN corepack enable && corepack prepare pnpm@10.34.5 --activate

WORKDIR /app

# Use the root workspace lockfile for reproducible installs.
# We create a minimal workspace root containing only the frontend so
# pnpm doesn't fail when other monorepo packages aren't copied into the image.
# The synthesized root manifest is derived from the real root package.json:
# pnpm --frozen-lockfile rejects specifier drift, and a hardcoded copy of
# the devDeps went stale once already (#266 renamed the typescript aliases).
COPY pnpm-lock.yaml .npmrc ./
COPY pnpm-workspace.yaml ./
COPY package.json /tmp/root-package.json
RUN node -e "const fs=require('fs');const p=require('/tmp/root-package.json');fs.writeFileSync('package.json',JSON.stringify({name:p.name,private:true,devDependencies:p.devDependencies}))"

# Copy frontend manifest first for dependency-layer caching
COPY catalyst-frontend/package.json ./catalyst-frontend/

# Install dependencies (pnpm will trim lockfile entries for missing workspaces)
RUN pnpm install --frozen-lockfile

# Copy frontend source
COPY catalyst-frontend/tsconfig.json catalyst-frontend/tsconfig.node.json ./catalyst-frontend/
COPY catalyst-frontend/vite.config.ts ./catalyst-frontend/
COPY catalyst-frontend/postcss.config.js ./catalyst-frontend/
COPY catalyst-frontend/tailwind.config.js ./catalyst-frontend/
COPY catalyst-frontend/index.html ./catalyst-frontend/
COPY catalyst-frontend/public ./catalyst-frontend/public
COPY catalyst-frontend/src ./catalyst-frontend/src

# External plugin frontends (vite alias @plugins → ../catalyst-plugins).
# Required so import.meta.glob() can compile in-tree plugins into the panel
# build: that copy shares the host React instance, so hooks work. The
# /plugins-assets/<name>/frontend.mjs runtime bundles remain the fallback for
# plugins with no build-time copy (third-party marketplace installs).
COPY catalyst-plugins ./catalyst-plugins

# Plugin frontends import @catalyst/plugin-sdk/frontend, which vite.config.ts
# aliases to the SDK source (no dist build-order dependency).
COPY packages/plugin-sdk/src ./packages/plugin-sdk/src

# Build
WORKDIR /app/catalyst-frontend
RUN pnpm run build

# Production stage — serve with nginx as the non-root nginx user.
FROM nginxinc/nginx-unprivileged:alpine@sha256:b5047b9b76845eac124358373c6852377c52e4b05834a47647e955dd91cb8f1e

USER root
# Remove stock default config (it listens on 8080; our template replaces it).
RUN rm -f /etc/nginx/conf.d/default.conf

# Defaults for the values substituted into the config template: PORT is the
# container's own listen port (8080 for the unprivileged nginx image),
# BACKEND_UPSTREAM_PORT the backend upstream port (set from
# BACKEND_INTERNAL_PORT by the compose stack), BACKEND_HOST the backend
# hostname. All are overridable at runtime (compose passes them explicitly).
# NGINX_ENTRYPOINT_LOCAL_RESOLVERS makes the nginx image export
# NGINX_LOCAL_RESOLVERS (the nameservers from /etc/resolv.conf) so the template
# can point nginx's runtime resolver at the DNS the container actually uses.
ENV PORT=8080
ENV BACKEND_UPSTREAM_PORT=3000
ENV BACKEND_HOST=backend
ENV NGINX_ENTRYPOINT_LOCAL_RESOLVERS=1
# Standalone default: trust no proxy for X-Forwarded-For. Compose overrides this
# with the compose network subnet (CATALYST_NETWORK_SUBNET).
ENV REAL_IP_FROM=127.0.0.1

# Copy the single nginx config (proxies /api, /auth, /ws, /docs, /health,
# /api/mcp and /api/deploy to backend). Installed as a template: the nginx
# image's entrypoint renders /etc/nginx/templates/*.template with envsubst,
# substituting ${PORT} from the environment.
COPY catalyst-frontend/nginx.conf /etc/nginx/templates/default.conf.template
# Shared security headers snippet included by the server block and by every
# location that declares its own add_header.
COPY catalyst-frontend/nginx-security-headers.conf /etc/nginx/snippets/catalyst-security-headers.conf

# Qualify BACKEND_HOST with a resolv.conf search domain when the short name only
# resolves that way; nginx's own resolver ignores search domains.
COPY catalyst-frontend/docker-entrypoint.d/16-backend-host.envsh /docker-entrypoint.d/16-backend-host.envsh
RUN chmod +x /docker-entrypoint.d/16-backend-host.envsh

# Copy built assets
COPY --from=build /app/catalyst-frontend/dist /usr/share/nginx/html

# The unprivileged image's own USER directive is nginx (uid 101); keep it
# explicit so this image can never drift back to running the master as root.
USER nginx

EXPOSE ${PORT}

CMD ["nginx", "-g", "daemon off;"]
