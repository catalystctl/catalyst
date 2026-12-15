# Catalyst — Standalone Docker/Podman Deployment

The fastest way to run Catalyst. Uses pre-built images from [GitHub Container Registry](https://github.com/catalystctl/catalyst/pkgs/container/catalyst-backend) — no building required.

> 🏠 **New here?** See [docs.catalystctl.com](https://docs.catalystctl.com/admin/installation/) for the absolute fastest path, or [First-time setup](https://docs.catalystctl.com/admin/first-time-setup/) for what the wizard asks and why.
>
> 🧑💻 **Developing Catalyst itself?** This directory also holds the development
> stack — `docker-compose.dev.yml` + `Dockerfile.dev`, driven by
> `pnpm run dev:stack` (Postgres, Redis, backend and Vite dev server in
> containers, hot-reloading). See [CONTRIBUTING.md](../CONTRIBUTING.md) and
> `pnpm run dev:stack:help`.

---

## ⚡ Super Quick Start (30 seconds)

```bash
cd catalyst-docker
cp .env.example .env
# Edit .env — set PUBLIC_URL, POSTGRES_PASSWORD, BETTER_AUTH_SECRET
nano .env
docker compose up -d
# Open PUBLIC_URL → complete Setup wizard → you are the admin
```

That's it. The first-run **Setup** wizard creates the administrator. No database seeding required.

---

## ⚠️ Agent WebSocket Routing (multi-worker / multi-instance setups)

Each agent holds one long-lived WebSocket to the panel. If you run **multiple
backend instances** behind a load balancer, or set `WORKERS > 1` inside a single
backend, commands to agents (`start`, `stop`, console, backups) will fail
intermittently unless the same agent always reaches the same backend process.

Rules of thumb:

- **Single instance, `WORKERS` unset/0/1** (the default): nothing to do — this is the supported setup.
- **Multiple backend instances**: your LB/reverse proxy must pin an agent's WebSocket session to the instance it connected to, and route the panel→agent command path through that same instance. Session affinity by cookie alone is not enough for machines — key on `nodeId` query parameter or source IP.
- **`WORKERS > 1` in one container**: agent sockets are process-local per Node worker; the panel logs a warning at boot. Prefer `WORKERS=0`.

---

## Table of Contents

- [What You Need](#what-you-need)
- [Quick Start (Step-by-Step)](#quick-start-step-by-step)
- [Configuration Reference](#configuration-reference)
- [Docker vs Podman](#docker-vs-podman)
- [TLS / HTTPS (Automatic)](#tls--https-automatic)
- [Updating](#updating)
- [Troubleshooting](#troubleshooting)
- [Security & Production Checklist](#security--production-checklist)
- [Next Steps](#next-steps)

> **Upgrading an existing install?** Run `bash update.sh` in this directory
> first — it refreshes the stack files (compose, nginx, diagnostics) from the
> upstream repo while keeping your `.env`. Then follow [Updating](#updating).

---

## What You Need

| Requirement | Minimum | Notes |
|---|---|---|
| **Docker** 20.10+ **or** **Podman** 4.0+ | Required | Docker Compose v2 plugin or `podman-compose` |
| **Architecture** | `linux/amd64` or `linux/arm64` | Pre-built images are multi-arch; `docker compose` pulls the matching manifest automatically |
| **Ports** | 8080, 3000, 5432, 6379 | Adjust in `.env` if conflicts |
| **RAM** | 2 GB | 4+ GB recommended |
| **Disk** | 10 GB | SSD recommended |

> **arm64 (Raspberry Pi, Ampere, Apple Silicon, Hetzner CAX, Oracle A1…):**
> releases from **v1.71.0** onward publish a multi-arch manifest covering
> `linux/amd64` and `linux/arm64`, so `docker compose up -d` just works. On
> v1.70.0 and earlier the pull fails with `no matching manifest for
> linux/arm64/v8` — see [Troubleshooting](#no-matching-manifest-for-linuxarm64v8).

### Rootless Podman — Privileged Ports

Rootless Podman cannot bind ports below 1024 by default. This setup uses **8080** by default to avoid the issue. If you need 80/443 (for TLS overlays), either:

```bash
# Option 1: Allow privileged ports system-wide
echo 'net.ipv4.ip_unprivileged_port_start=80' | sudo tee -a /etc/sysctl.conf
sudo sysctl -p

# Option 2: Use high ports only (this is the default)
# FRONTEND_PORT=0.0.0.0:8080  ← already set in .env.example
```

---

## Quick Start (Step-by-Step)

### 1. Configure `.env`

Copy the example file and edit:

```bash
cp .env.example .env
nano .env
```

#### Required Variables

| Variable | Required | How to Set | Description |
|---|---|---|---|
| `PUBLIC_URL` | ✅ Yes | Your browser URL | `http://localhost:8080` or `http://192.168.1.78:8080` |
| `POSTGRES_PASSWORD` | ✅ Yes | Strong password | Database password (≥16 chars recommended) |
| `BETTER_AUTH_SECRET` | ✅ Yes | `openssl rand -base64 32` | Session encryption key |
| `REDIS_PASSWORD` | ✅ Yes | `openssl rand -base64 24 \| tr -d '/+='` | Redis auth password — the stack starts Redis with `--requirepass` |
| `BACKUP_CREDENTIALS_ENCRYPTION_KEY` | ✅ Yes (backups) | `openssl rand -base64 32` | Encrypts stored S3/SFTP backup credentials; the backend refuses to save them unencrypted |
| `BACKUP_ENCRYPTION_KEY` | Optional | `openssl rand -base64 32` | Encrypts backup archives on the node before they are stored; see [Backup encryption](#backup-encryption) |

#### Backup encryption

With `BACKUP_ENCRYPTION_KEY` set, the node agent encrypts every backup archive
before it is stored. Keep the key stable — an archive encrypted under a previous
key cannot be decrypted (and therefore cannot be restored).

Encryption is all-or-nothing. If the agent cannot encrypt an archive, the backup
**fails**: the plaintext archive stays on the node but is never uploaded to S3 or
SFTP and is never recorded as encrypted (GHSA-hg89-9qpg-jx76). Backups recorded
as "encrypted" *before* that fix may be plaintext, so treat them as untrusted
until a restore has proved they decrypt; create the backup again if it does not.

#### Recommended Variables

| Variable | Default | When to Change |
|---|---|---|
| `PASSKEY_RP_ID` | `localhost` | Set to hostname from `PUBLIC_URL` for passkeys |
| `FRONTEND_PORT` | `0.0.0.0:8080` (installed `.env`; bare compose fallback is `127.0.0.1:8080`) | Change to `127.0.0.1:8080` to block external access. Ignored when a Caddy/Traefik overlay is active on Compose v2 — the overlay resets the frontend `ports` list (see [TLS / HTTPS](#tls--https-automatic)) |
| `PORT` | `8080` | Nginx listen port inside the frontend container (runs as the non-root nginx user). Advanced use — to move the panel for users, change `FRONTEND_PORT` instead. |
| `BACKEND_PORT` | `127.0.0.1:3000` | Already loopback-only. Set the host side to `0.0.0.0:3000` only if an external client must reach the API directly |
| `BACKEND_INTERNAL_PORT` | `3000` | Port the backend listens on inside its container. Advanced use — the frontend nginx upstream, backend healthcheck, and published mapping all follow it. |

> SFTP is served by the node agent (default port `2022`), not by this compose stack.

> **`PUBLIC_URL` is the single source of truth.** It automatically drives `BETTER_AUTH_URL`, `CORS_ORIGIN`, `FRONTEND_URL`, `BACKEND_EXTERNAL_ADDRESS`, and `BACKEND_URL`. You only need to override those individually for split DNS setups.

#### LAN / Remote Access

If accessing from another machine on your network (not just `localhost`):

```bash
# Find your LAN IP
hostname -I | awk '{print $1}'

# Then in .env:
PUBLIC_URL=http://<YOUR_LAN_IP>:8080
PASSKEY_RP_ID=<YOUR_LAN_IP>
FRONTEND_PORT=0.0.0.0:8080
BACKEND_PORT=0.0.0.0:3000
```

### 2. Start the stack

```bash
# Docker
docker compose up -d

# Podman
podman compose up -d
```

> **Note:** `podman-compose` may appear to hang — it waits for healthchecks. This is normal. Verify in another terminal: `docker ps` or `podman ps`.

### 3. Verify everything is running

```bash
docker compose ps
# or
podman compose ps
```

Expected output — all four containers `Up`, each showing `(healthy)` once its
healthcheck passes (the frontend's has a 10s start period):

| Container | Status | Exposed Port |
|---|---|---|
| `catalyst-postgres` | `healthy` | `127.0.0.1:5432` |
| `catalyst-redis` | `healthy` | `127.0.0.1:6379` |
| `catalyst-backend` | `healthy` | `127.0.0.1:3000` |
| `catalyst-frontend` | `healthy` | `0.0.0.0:8080` |

If any container shows `(unhealthy)` or `Restarting`, see [Troubleshooting](#troubleshooting).

### 4. Access the panel

Open `PUBLIC_URL` in your browser (e.g. `http://192.168.1.78:8080`).

Complete the **Setup** wizard on first visit; that account becomes the administrator and open registration is disabled.

The image ships no demo data — the wizard creates the first admin, and every
other user/server is created from the panel. The runtime image holds only the
`pnpm deploy --prod` tree (`catalyst-backend/Dockerfile`): `tsx` is a dev
dependency and `pnpm` is not on `PATH`, so `pnpm run db:seed` cannot be run
inside the backend container.

---

## Configuration Reference

### Services

The Docker Compose stack defines four services:

| Service | Image | Purpose | Exposed Port |
|---|---|---|---|
| `postgres` | `postgres:16-alpine` | Primary database | `127.0.0.1:5432` |
| `redis` | `redis:7.4-alpine` | Cross-instance cache/pub-sub (config, rate limits, session-cache invalidation). Sessions themselves live in PostgreSQL; `REDIS_ENABLED=false` runs without it | `127.0.0.1:6379` |
| `backend` | `ghcr.io/catalystctl/catalyst-backend:latest` | Fastify API (SFTP runs on the node agent, not here) | `127.0.0.1:3000` |
| `frontend` | `ghcr.io/catalystctl/catalyst-frontend:latest` | Nginx static SPA | `0.0.0.0:8080` |

### Service Dependencies

```
frontend → backend → postgres
```

The frontend waits for the backend health check; the backend waits for
PostgreSQL only — without Redis it degrades to Postgres + process-local state.

### Volumes

All data persists in named volumes:

| Volume | Purpose |
|---|---|
| `catalyst-postgres-data` | PostgreSQL database files |
| `catalyst-server-data` | Game server files |
| `catalyst-backup-data` | Backup archives |
| `catalyst-plugin-data` | Installed plugins |
| `caddy-data` | Caddy TLS certificates (Caddy overlay) |
| `caddy-config` | Caddy runtime config (Caddy overlay) |
| `traefik-certs` | Traefik ACME certificates (Traefik overlay) |

### Environment Injection

Setting `PUBLIC_URL` automatically configures:
- `BETTER_AUTH_URL`
- `CORS_ORIGIN`
- `FRONTEND_URL`
- `BACKEND_EXTERNAL_ADDRESS`
- `BACKEND_URL`

You only need to override these individually for split internal/external setups.

---

## Docker vs Podman

Both Docker and Podman are fully supported. The workflow is identical — just replace `docker` with `podman`:

| Task | Docker | Podman |
|---|---|---|
| Start stack | `docker compose up -d` | `podman compose up -d` |
| View logs | `docker compose logs -f` | `podman compose logs -f` |
| Pull updates | `docker compose pull` | `podman compose pull` |
| View containers | `docker ps` | `podman ps` |
| Stop stack | `docker compose down` | `podman compose down` |

### Podman-Specific Notes

1. **Privileged ports:** Rootless Podman cannot bind below 1024. Use port 8080 (default) or allow privileged ports (see [What You Need](#what-you-need)).

2. **TLS overlays:** the Caddy/Traefik overlays reset the frontend `ports` list with the Compose-spec `!reset` tag, which `podman-compose` does not understand — it refuses to load those overlays. Run them through a Compose v2 binary instead (`podman compose` prefers an installed `docker-compose`; force one with `PODMAN_COMPOSE_PROVIDER=/path/to/docker-compose`), or drop the `ports: !reset []` line from your copy of the overlay and set `FRONTEND_PORT=127.0.0.1:8080` in `.env` so the merged mapping binds loopback only. See [TLS / HTTPS](#tls--https-automatic).

3. **Docker socket path:** If running the agent on the same host, adjust the socket path:
   ```yaml
   volumes:
     - /run/user/1000/podman/podman.sock:/var/run/docker.sock
   ```

---

## TLS / HTTPS (Automatic)

Two compose overlay files provide automatic HTTPS with Let's Encrypt. Choose one:

| Option | Best For | Compose File |
|---|---|---|
| **Caddy** | Simplicity — zero-config, 2-line Caddyfile | `docker-compose.caddy.yml` |
| **Traefik** | Advanced — Docker-native discovery, dashboard | `docker-compose.traefik.yml` |

Both overlays:
- Remove direct frontend host exposure (the frontend is reachable only through the proxy)
- Auto-obtain and renew Let's Encrypt certificates (ACME HTTP-01)
- Redirect HTTP → HTTPS automatically
- Persist certificates across restarts

> **Frontend exposure and Compose versions:** Compose *merges* multi-value
> options such as `ports`, so the `ports: []` these overlays used to set did not
> remove the base mapping — the panel's plain HTTP port stayed published on
> `0.0.0.0` (issue #452). Both overlays now reset the inherited list with the
> Compose-spec `!reset` tag, so on **Docker Compose v2.24+** (verified working
> on v2.20–v2.24 and v5.8.1) the frontend publishes **no host port at all**:
> only Caddy/Traefik listen on 80/443, `FRONTEND_PORT` is ignored, and the
> Traefik dashboard's `127.0.0.1:8080` can no longer collide with the panel
> port. Confirm with
> `docker compose -f docker-compose.yml -f docker-compose.caddy.yml config`.
>
> **Older engines:** `docker-compose` 1.x and `podman-compose` parse the
> overlays with a plain YAML parser that rejects `!reset`, so they cannot load
> them at all. On such an engine, delete the `ports: !reset []` line from your
> copy of the overlay and set `FRONTEND_PORT=127.0.0.1:8080` in `.env`, so the
> merged base mapping binds loopback only — otherwise the panel's HTTP port
> stays reachable on every interface.

### Prerequisites for TLS

1. DNS **A record** pointing your domain to this host's public IP
2. Ports **80** and **443** reachable from the internet (required for ACME challenge)
3. For rootless Podman: allow privileged ports (see [What You Need](#what-you-need))

### Option A: Caddy (Recommended)

**1. Configure `.env`:**

```bash
DOMAIN=panel.example.com
ACME_EMAIL=admin@example.com        # optional but recommended
PUBLIC_URL=https://panel.example.com  # must be https://
NODE_ENV=production                   # enables HSTS in the backend
```

**2. Start with the Caddy overlay:**

```bash
docker compose -f docker-compose.yml -f docker-compose.caddy.yml up -d
```

That's it. Visit `https://panel.example.com` — Caddy handles everything.

### Option B: Traefik

**1. Configure `.env` (same as Caddy):**

```bash
DOMAIN=panel.example.com
ACME_EMAIL=admin@example.com
PUBLIC_URL=https://panel.example.com
NODE_ENV=production
```

**2. Start with the Traefik overlay:**

```bash
docker compose -f docker-compose.yml -f docker-compose.traefik.yml up -d
```

**3. Traefik dashboard:**

The insecure dashboard listener was removed. Traefik discovers containers
through a read-only `docker-socket-proxy` sidecar (`CONTAINERS`, `NETWORKS`,
`SERVICES`, `TASKS`, `EVENTS`; no POST endpoints), not the raw Docker socket.
To use the dashboard, enable `api.dashboard: true` in `traefik/traefik.yml` and
expose it behind an authenticated router — never on an unauthenticated port.

> **Security:** `TRAEFIK_DASHBOARD_PORT` is no longer used; the overlay does
> not publish a dashboard port. Both Caddy and Traefik drop all capabilities
> except `NET_BIND_SERVICE` and run with `no-new-privileges`.

### Switching from Plain HTTP to HTTPS

If you already have a running stack without TLS:

1. Update `.env` — set `DOMAIN`, `PUBLIC_URL=https://...`, and `NODE_ENV=production`
2. Pull updated images: `docker compose pull`
3. Start with overlay: `docker compose -f docker-compose.yml -f docker-compose.caddy.yml up -d`

### How TLS Works

```
Internet → Caddy/Traefik (443/80) → frontend nginx (:80) → backend (:3000)
```

- The **reverse proxy** terminates TLS and forwards plain HTTP to nginx
- **nginx** preserves the `X-Forwarded-Proto: https` header
- The **backend** sees the correct protocol and applies security headers
- **SFTP** is unaffected — it's served by the node agent (default port 2022), a separate protocol

### ⚠️ HSTS Warning

When `NODE_ENV=production`, the backend sets:
- `Strict-Transport-Security` (HSTS) — forces browsers to use HTTPS
- `upgrade-insecure-requests` in CSP — auto-upgrades HTTP to HTTPS

**Never set `NODE_ENV=production` with plain HTTP.** Browsers will cache HSTS and refuse to load `http://` resources, breaking the panel. Keep `NODE_ENV=development` when running without TLS.

### PASSKEY_RP_ID Must Match Your Domain

WebAuthn/Passkey authentication will fail if `PASSKEY_RP_ID` doesn't match your domain:

```bash
# For https://panel.example.com → PASSKEY_RP_ID=panel.example.com
# For http://localhost:8080 → PASSKEY_RP_ID=localhost
# For LAN → PASSKEY_RP_ID=192.168.1.100
```

No protocol, no port — the bare hostname or IP only.

---

## Updating

### Step 1: Update stack files

Pull the latest compose/nginx/diagnostic files from the upstream repo while
keeping your `.env` (and any `docker-compose.override.yml`) untouched:

```bash
bash update.sh            # or: bash update.sh --dry-run to preview
```

Same thing via the installer (works even when this directory predates
`update.sh` — it fetches the script first): `bash install.sh --update`
run from the directory *above* this one.

`update.sh` backs up your current files first (undo:
`bash update.sh --restore <backup-dir>`), applies known file renames, and
appends any new `.env` variables from `.env.example` with their defaults
(your existing values are never modified). Backups are created with mode 0700
(they contain `.env`), the last 5 are kept, and a `pg_dump` of the running
database is stored inside the backup (`postgres-<timestamp>.sql`, mode 0600)
before any stack file changes — a failed dump aborts the update.

For a pinned release, `update.sh` downloads the release-published
`catalyst-docker-vX.Y.Z.tar.gz` and verifies its `.sha256`
(`update.sh --version`; missing checksum fails closed). The install manifest
also records `stack_commit`, pinning fallback archives to the release commit.
Set `CATALYST_VERIFY_ATTESTATION=1` to require `gh attestation verify` over the
manifest/archive/`update.sh`, and `CATALYST_VERIFY_SIGNATURE=1` to require a
keyless cosign signature on the panel images. `install.sh` verifies the
refreshed `update.sh` against its published `.sha256` the same way.

A versioned install stays on its release: `update.sh` reads the recorded
`.install-manifest.json` and re-pins the same immutable image digests instead
of following `main`/`latest`. To move to another release, run
`bash update.sh --version vX.Y.Z` (or download that release's `install.sh`).
`bash update.sh --branch main` switches back to branch images.

### Step 2: Update images

Pull the latest pre-built images and restart:

```bash
docker compose pull
docker compose up -d
```

The backend entrypoint automatically runs database migrations on startup. No manual migration step needed.

> **Post-upgrade:** Verify node agents are connected in the admin panel. For node deployment procedures, see [Installing a node](https://docs.catalystctl.com/admin/nodes/installing/).

---

## Troubleshooting

### One-click diagnostics (redacted — safe to share)

If anything is broken, run the bundle script from this directory and share
the output file with support or your AI agent. Secrets are replaced with
`[REDACTED]`; hostnames and ports are kept for routing debugging.

```bash
cd catalyst-docker
bash diagnose.sh
# → catalyst-diagnostics-<timestamp>.txt (+ .tar.gz)
```

Options: `--lines=N` (default 500), `--full` (2000 lines + inspect),
`--mask-hosts` (also hide IPs/domains), `--skip-agent` (panel only).

On an older install without `diagnose.sh` yet:

```bash
curl -fsSL https://raw.githubusercontent.com/catalystctl/catalyst/main/catalyst-docker/diagnose.sh -o /tmp/diagnose.sh \
  && bash /tmp/diagnose.sh --compose-dir ~/catalyst-docker
```

### Containers won't start or keep restarting

```bash
# Check all container statuses
docker compose ps

# Check logs for the failing container
docker compose logs --tail=50 backend
docker compose logs --tail=50 postgres
docker compose logs --tail=50 redis
```

**Common causes:**

| Symptom | Cause | Fix |
|---|---|---|
| Backend crashes on start | Missing `BETTER_AUTH_SECRET` or `POSTGRES_PASSWORD` | Verify both are set in `.env` |
| Backend keeps restarting | Database not ready yet | Wait 30s for postgres healthcheck; check `docker compose logs postgres` |
| Frontend never starts | Backend unhealthy | Fix backend first; frontend depends on backend |
| Port already in use | Another service uses 8080 or 3000 | Change the host side in `.env` (`FRONTEND_PORT` / `BACKEND_PORT`); a host-network collision instead needs `PORT` / `BACKEND_INTERNAL_PORT` |

### Health check failures

```bash
# Check individual health
docker compose exec backend sh -c 'curl -sf http://localhost:${PORT:-3000}/health' || echo "UNHEALTHY"
docker compose exec postgres pg_isready -U catalyst || echo "UNHEALTHY"
docker compose exec redis redis-cli --no-auth-warning ping || echo "UNHEALTHY"
```

**PostgreSQL failing health check:**
- Ensure `POSTGRES_PASSWORD` is set and non-empty
- Check if the database volume is corrupted: `docker compose logs postgres`

**Backend failing health check:**
- Usually means it can't connect to PostgreSQL
- Verify `DATABASE_URL` is constructed correctly (derived from `POSTGRES_PASSWORD`)
- Check `docker compose logs backend` for connection errors

### Port conflicts

```bash
# Check what's using a port
ss -tlnp | grep :8080
ss -tlnp | grep :3000

# Change in .env, e.g.:
FRONTEND_PORT=0.0.0.0:8081
BACKEND_PORT=127.0.0.1:3001
```

> **Internal vs external frontend port:** `FRONTEND_PORT` changes the host
> port users visit. The nginx port *inside* the container is `PORT` (default
> 8080, backend-style env var) — Compose publishes `"FRONTEND_HOST:PORT"`, and
> the Caddy/Traefik overlays follow `PORT` automatically. Only change `PORT`
> for advanced setups (e.g. a proxy you own targets a nonstandard container
> port); it does not affect which port users type into the browser.

### 502 on every /api request

The SPA loads but `/api`, `/auth` and `/ws` all return 502 — nginx cannot
resolve the backend. Look for the resolver error in the frontend log:

```bash
docker compose logs frontend | grep -i 'backend could not be resolved'
```

The bundled compose stack and the image use the same nginx config, which
resolves `backend` at request time through nginx's resolver (no startup-only
`proxy_pass backend:PORT`). If you hit a resolve failure with the bundled
stack, check the frontend's `/etc/resolv.conf` / `NGINX_LOCAL_RESOLVERS`; when
running the frontend image directly (Kubernetes, Podman, host networking), set
`BACKEND_HOST` — and `NGINX_LOCAL_RESOLVERS` if the container's own DNS is
wrong — as described in
[Customizing the nginx configuration](#customizing-the-nginx-configuration-advanced).
`wget http://backend:3000/health` succeeding inside the container while nginx
logs a resolve failure is the signature of a resolver mismatch.

### Customizing the nginx configuration (advanced)

The frontend container renders its nginx config from a template at startup
(`/etc/nginx/templates/default.conf.template` → `/etc/nginx/conf.d/default.conf`,
with `${PORT}` and the backend variables substituted). The single source of
truth is **`catalyst-frontend/nginx.conf`**
(`catalyst-docker/nginx/default.conf.template` is a symlink to it, baked into
the image — compose does not mount a separate copy). To customize, don't edit
the running container — copy `catalyst-frontend/nginx.conf`, edit the copy,
and point an override file at it:

```yaml
# docker-compose.override.yml
services:
  frontend:
    volumes:
      - ./nginx/my-default.conf.template:/etc/nginx/templates/default.conf.template:ro
```

Then `docker compose up -d`. Verify your render with:
`docker compose exec frontend grep listen /etc/nginx/conf.d/default.conf`

The image's built-in template (used by compose too) resolves the backend at
request time through nginx's resolver, pointed at the container's own
`/etc/resolv.conf` by `docker-entrypoint.d/16-backend-host.envsh`. Two
environment variables tune it:

| Variable | Default | Purpose |
|---|---|---|
| `BACKEND_HOST` | `backend` | Backend hostname. A short name is qualified with a `resolv.conf` search domain when it only resolves that way (a Kubernetes Service, for example); set an FQDN to override. |
| `NGINX_LOCAL_RESOLVERS` | from `/etc/resolv.conf` | Nameservers nginx resolves `BACKEND_HOST` against. Set `NGINX_ENTRYPOINT_LOCAL_RESOLVERS=0` to stop the image deriving it. |

Security headers (CSP, HSTS behind TLS, X-Frame-Options, nosniff, COOP/CORP,
…) live in `catalyst-frontend/nginx-security-headers.conf`, included at server
level and in every location that declares its own `add_header` (nginx drops
inherited headers in such locations). `X-Forwarded-For` is trusted only from
the compose network subnet `CATALYST_NETWORK_SUBNET` (default
`172.28.0.0/24`); a direct LAN client can no longer spoof its address. If that
subnet collides with another network on the host, set
`CATALYST_NETWORK_SUBNET` in `.env` (it feeds both the compose network and
`REAL_IP_FROM` in nginx).

Compose healthchecks use `wget` (busybox, shipped in the nginx image); the
runtime image does not contain `curl`. Every service runs with dropped
capabilities and `no-new-privileges`; Redis is additionally read-only, and
json-file log limits (10 MB × 5) bound every service.

### Database connection issues

**Symptom:** `Error: P1001 Can't reach database server`

```bash
# Verify PostgreSQL is running
docker compose ps postgres
docker compose logs postgres

# Ensure POSTGRES_PASSWORD is set in .env
grep POSTGRES_PASSWORD .env

# Test connection manually
docker compose exec postgres psql -U catalyst -d catalyst_db -c "SELECT 1;"
```

**Symptom:** `Error: P1000 Authentication failed` / postgres log
`password authentication failed for user "catalyst"`

**Cause:** `POSTGRES_PASSWORD` in `.env` no longer matches the password stored
inside the existing `catalyst-postgres-data` volume. The official Postgres image
only reads `POSTGRES_PASSWORD` the **first** time the data directory is created.
This commonly happens after:
- re-running `install.sh --reconfigure` / a second install that regenerated secrets
- editing `POSTGRES_PASSWORD` in `.env` and restarting without wiping volumes
- uninstalling (which keeps volumes) then installing again with a new password

**Fix (fresh install / wipe data):**

```bash
docker compose down
# Project-prefixed name is typically catalyst-docker_catalyst-postgres-data
docker volume ls | grep catalyst-postgres
docker volume rm <the-postgres-volume-name>
docker compose up -d
```

**Fix (keep data, restore the old password):** put the original password back in
`.env` as `POSTGRES_PASSWORD=...`, then `docker compose up -d --force-recreate backend`.

**Fix (keep data, set a new password inside Postgres):**

```bash
# From the host, using the CURRENT (old) password via the postgres container
# which authenticates locally as the superuser without the app password:
docker compose exec postgres psql -U catalyst -d catalyst_db \
  -c "ALTER USER catalyst WITH PASSWORD 'your-new-password';"
# Then set POSTGRES_PASSWORD=your-new-password in .env and recreate backend.
```

### `podman compose up -d` hangs

This is normal — `podman-compose` waits for all healthchecks before returning. Check progress:

```bash
podman ps
```

If stuck for more than 3 minutes, check individual container logs:

```bash
podman logs catalyst-backend
podman logs catalyst-postgres
podman logs catalyst-redis
```

### Redis healthcheck failing

The healthcheck must use `CMD-SHELL` string form (not JSON array) for podman compatibility. The compose file is already patched for this.

### `no matching manifest for linux/arm64/v8`

```
Error response from daemon: no matching manifest for linux/arm64/v8
in the manifest list entries
```

You are on an arm64 host and the release you are pulling predates multi-arch
publishing, so the panel images exist for `linux/amd64` only. (The
accompanying `No such image: postgres:16-alpine` / `redis:7.4-alpine` lines are
a knock-on effect — those images are multi-arch and are only "missing" because
the failed image build aborted their in-flight pulls.)

Check which architectures a tag actually provides:

```bash
docker buildx imagetools inspect ghcr.io/catalystctl/catalyst-backend:latest
```

Then either:

1. **Update to a release that ships arm64** (v1.71.0+). Run
   `bash update.sh` in this directory to refresh the stack files, then
   `docker compose pull && docker compose up -d`. The compose file references
   the `:latest` tag for both panel images, so a fresh pull is what moves you
   onto the multi-arch manifest. To pin a specific version instead, point the
   `image:` line for `backend`/`frontend` at an explicit tag
   (`ghcr.io/catalystctl/catalyst-backend:v1.71.0`).
2. **Build from source instead of pulling** — the repo ships a compose overlay
   that swaps the published images for local build contexts:
   ```bash
   docker compose -f docker-compose.yml -f docker-compose.test.yml up -d --build
   ```
   Note `docker-compose.test.yml` also defines an `agent` service; that
   runtime belongs on a **game-server node**, not on the panel host, so omit it
   for a panel-only deployment.

Do **not** force `platform: linux/amd64` to run the amd64 images under
emulation. The Node backend and Postgres under QEMU are slow enough to cause
health-check timeouts and a boot loop.

### `rootlessport cannot expose privileged port 80`

Rootless Podman cannot bind ports below 1024. Two options:

1. **Use high port (default):** `FRONTEND_PORT=0.0.0.0:8080`
2. **Allow privileged ports:**
   ```bash
   echo 'net.ipv4.ip_unprivileged_port_start=80' | sudo tee -a /etc/sysctl.conf
   sudo sysctl -p
   ```

### Reset everything (⚠️ destroys all data)

```bash
docker compose down -v
# This deletes all volumes including databases, server files, and backups
```

---

## Security & Production Checklist

Before exposing Catalyst to the internet, complete this checklist:

- [ ] Set `NODE_ENV=production` in `.env`
- [ ] Change `POSTGRES_PASSWORD` from the example value (≥16 characters)
- [ ] Generate a strong `BETTER_AUTH_SECRET` (`openssl rand -base64 32`)
- [ ] Set up TLS (Caddy, Traefik, or external reverse proxy)
- [ ] Set `PUBLIC_URL` to your real domain (`https://panel.example.com`)
- [ ] Set `PASSKEY_RP_ID` to match your domain
- [ ] Disable external PostgreSQL access (keep `POSTGRES_PORT=127.0.0.1:5432`)
- [ ] Keep Redis localhost-only (`REDIS_PORT=127.0.0.1:6379`); never publish `0.0.0.0:6379`
- [ ] Generate a backup encryption key: `openssl rand -base64 32`
- [ ] Configure SMTP for password resets and notifications
- [ ] Set up automated database backups
- [ ] Review and adjust rate limits in Admin → Security
- [ ] Enable audit log retention (default: 90 days)
- [ ] Set `COOKIE_SECURE=true` when behind HTTPS
- [ ] Configure OAuth providers if using SSO
- [ ] Set up monitoring and alerting

### View Logs

```bash
# All services (follow mode)
docker compose logs -f

# Specific service
docker compose logs -f backend
docker compose logs -f postgres

# Last 100 lines
docker compose logs --tail=100 backend
```

### Useful Commands

| Command | Description |
|---|---|
| `docker compose up -d` | Start all services |
| `docker compose up -d --build` | Build and start (if building from source) |
| `docker compose logs -f` | Tail all logs |
| `docker compose logs -f backend` | Tail backend logs |
| `docker compose exec backend sh` | Shell into backend container |
| `docker compose down` | Stop services (keep volumes) |
| `docker compose down -v` | Stop and delete all data volumes |
| `docker compose ps` | List service status |
| `docker compose pull` | Update images to latest |

---

## Next Steps

- **New user?** Read [Your first server](https://docs.catalystctl.com/getting-started/first-server/) for a walkthrough: create your first server, install the agent, manage templates.
- **Admin?** Read the [Administrator Guide](https://docs.catalystctl.com/admin/overview/) for node deployment, user management, RBAC, and system configuration.
- **Developer?** Read [CONTRIBUTING.md](../CONTRIBUTING.md) for local dev setup and testing, and [Plugin development](https://docs.catalystctl.com/api/plugins/) for the plugin SDK.
- **API integration?** Read the [REST API guide](https://docs.catalystctl.com/api/overview/) and the [generated reference](https://docs.catalystctl.com/api/reference/) for the complete contract.
- **Full details?** Read [Installation](https://docs.catalystctl.com/admin/installation/) and [Configuration](https://docs.catalystctl.com/admin/configuration/) for every option, edge case, and advanced setting.

---

*Last updated: 2026-10-20*
