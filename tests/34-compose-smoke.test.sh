#!/usr/bin/env bash
# Compose smoke test: build the panel images, start the stack, and assert
# health + security headers on the real nginx runtime.
#
# Uses Docker or Podman (rootless works). Runs the base compose file plus
# docker-compose.test.yml (local build contexts) plus the smoke override
# (uts: host), on ephemeral loopback ports, with a throwaway project name.
#
# Run directly: bash tests/34-compose-smoke.test.sh
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
COMPOSE_DIR="$REPO_ROOT/catalyst-docker"
OVERRIDE="$SCRIPT_DIR/compose-smoke.override.yml"
PROJECT="catalyst-smoke-$$"

PASS=0
FAIL=0
pass() { PASS=$((PASS + 1)); echo "  PASS: $*"; }
fail() { FAIL=$((FAIL + 1)); echo "  FAIL: $*" >&2; }

# ── Runtime + compose detection ─────────────────────────────────────────────
RUNTIME=""
COMPOSE=()
if command -v docker >/dev/null 2>&1 && docker compose version >/dev/null 2>&1; then
    RUNTIME="docker"
    COMPOSE=(docker compose)
elif command -v docker-compose >/dev/null 2>&1; then
    RUNTIME="docker"
    COMPOSE=(docker-compose)
elif command -v podman-compose >/dev/null 2>&1; then
    RUNTIME="podman"
    COMPOSE=(podman-compose)
elif command -v podman >/dev/null 2>&1 && podman compose version >/dev/null 2>&1; then
    RUNTIME="podman"
    COMPOSE=(podman compose)
else
    echo "  SKIP: no docker/podman compose available" >&2
    exit 0
fi

if [[ ! -d "$REPO_ROOT/catalyst-plugins" ]]; then
    echo "  FAIL: $REPO_ROOT/catalyst-plugins is missing (frontend image COPYs it)" >&2
    exit 1
fi

free_port() {
    if command -v python3 >/dev/null 2>&1; then
        python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1]); s.close()'
    elif command -v node >/dev/null 2>&1; then
        node -e 'const s=require("net").createServer(); s.listen(0,"127.0.0.1",()=>{console.log(s.address().port); s.close()})'
    else
        echo $((20000 + RANDOM % 20000))
    fi
}

PG_HOST_PORT="$(free_port)"
REDIS_HOST_PORT="$(free_port)"
BACKEND_HOST_PORT="$(free_port)"
FRONTEND_HOST_PORT="$(free_port)"

# Stack environment: throwaway secrets, loopback ephemeral ports.
export POSTGRES_USER=catalyst
export POSTGRES_PASSWORD=smoke_test_password
export POSTGRES_DB=catalyst_db
export REDIS_PASSWORD=smoke_test_redis_password
export BETTER_AUTH_SECRET=smoke-test-secret-do-not-use-in-production
export API_KEY_SECRET=smoke-test-api-key-secret
export PUBLIC_URL="http://127.0.0.1:${FRONTEND_HOST_PORT}"
export PORT=8080
export POSTGRES_PORT="127.0.0.1:${PG_HOST_PORT}"
export REDIS_PORT="127.0.0.1:${REDIS_HOST_PORT}"
export BACKEND_PORT="127.0.0.1:${BACKEND_HOST_PORT}"
export BACKEND_INTERNAL_PORT=3000
export FRONTEND_PORT="127.0.0.1:${FRONTEND_HOST_PORT}"
export CATALYST_COMPOSE_DIR="$COMPOSE_DIR"
export CATALYST_NETWORK_SUBNET=172.28.0.0/24
# Export every value the base compose file interpolates: podman-compose 1.3
# leaves ${VAR:-default} expressions unexpanded when VAR is unset (documented
# in docker-compose.dev.yml), which otherwise passes literal strings to the
# backend's config validator.
export NODE_ENV=test
export TZ=UTC
export LOG_LEVEL=info
export SETUP_TOKEN=""
export PASSKEY_RP_ID=localhost
export TRUST_PROXY=true
export CORS_ORIGIN="$PUBLIC_URL"
export FRONTEND_URL="$PUBLIC_URL"
export BACKEND_EXTERNAL_ADDRESS="$PUBLIC_URL"
export BACKEND_URL="$PUBLIC_URL"
export REDIS_URL="redis://:${REDIS_PASSWORD}@redis:6379"
export DATABASE_URL="postgresql://${POSTGRES_USER}:${POSTGRES_PASSWORD}@postgres:5432/${POSTGRES_DB}"
export BACKUP_STORAGE_MODE=local
export BACKUP_S3_BUCKET=""
export BACKUP_S3_REGION=""
export BACKUP_S3_ACCESS_KEY=""
export BACKUP_S3_SECRET_KEY=""
export BACKUP_S3_ENDPOINT=""
export BACKUP_S3_PATH_STYLE=""
export BACKUP_CREDENTIALS_ENCRYPTION_KEY=""
export WS_MAX_PAYLOAD_BYTES=8388608
export APP_NAME=Catalyst
export ENABLE_COMPRESSION=false
export WEBHOOK_URLS=""
export WEBHOOK_SECRET=""
export SUSPENSION_ENFORCED=true
export SUSPENSION_DELETE_BLOCKED=false
export SUSPENSION_DELETE_POLICY=block
export PLUGIN_MARKETPLACE_URLS=""
export PLUGIN_MARKETPLACE_ALLOW_LOCAL=false
export WHMCS_OIDC_CLIENT_ID=""
export WHMCS_OIDC_CLIENT_SECRET=""
export WHMCS_OIDC_DISCOVERY_URL=""
export PAYMENTER_OIDC_CLIENT_ID=""
export PAYMENTER_OIDC_CLIENT_SECRET=""
export PAYMENTER_OIDC_DISCOVERY_URL=""
export AUTO_UPDATE_ENABLED=false
export AUTO_UPDATE_INTERVAL_MS=3600000
export AUTO_UPDATE_AUTO_TRIGGER=false
export AUTO_UPDATE_DOCKER_COMPOSE_PATH="${COMPOSE_DIR}/docker-compose.yml"
export CONSOLE_OUTPUT_BYTE_LIMIT_BYTES=524288
export MAX_DISK_MB=1048576

compose() {
    (
        cd "$COMPOSE_DIR"
        "${COMPOSE[@]}" -p "$PROJECT" \
            -f docker-compose.yml \
            -f "$OVERRIDE" \
            "$@"
    )
}

compose_timeout() { # compose_timeout <seconds> <compose args...>
    local secs="$1"; shift
    (
        cd "$COMPOSE_DIR"
        timeout "$secs" "${COMPOSE[@]}" -p "$PROJECT" \
            -f docker-compose.yml \
            -f "$OVERRIDE" \
            "$@"
    )
}

cleanup() {
    echo "  → cleaning up ${PROJECT}"
    compose down -v --remove-orphans >/dev/null 2>&1 || true
    "$RUNTIME" rm -f catalyst-smoke-postgres catalyst-smoke-redis \
        catalyst-smoke-backend catalyst-smoke-frontend >/dev/null 2>&1 || true
    local vol
    for vol in $("$RUNTIME" volume ls --format '{{.Name}}' 2>/dev/null | grep "^${PROJECT}_" || true); do
        "$RUNTIME" volume rm "$vol" >/dev/null 2>&1 || true
    done
    "$RUNTIME" network rm "${PROJECT}_default" >/dev/null 2>&1 || true
}
trap cleanup EXIT

# Find the running container for a compose service (honours container_name;
# falls back to a name match in case an engine prefixes the project name).
service_container() { # service_container <service>
    local svc="$1" c
    case "$svc" in
        postgres) c="catalyst-smoke-postgres" ;;
        redis) c="catalyst-smoke-redis" ;;
        backend) c="catalyst-smoke-backend" ;;
        frontend) c="catalyst-smoke-frontend" ;;
    esac
    if "$RUNTIME" inspect "$c" >/dev/null 2>&1; then
        echo "$c"
    else
        "$RUNTIME" ps -a --format '{{.Names}}' 2>/dev/null \
            | grep -m1 -E "catalyst-smoke.*${svc}|${PROJECT}.*${svc}" || echo "$c"
    fi
}

health_of() { # health_of <container>: prints healthy/unhealthy/starting/unknown
    local c="$1" status
    status="$("$RUNTIME" inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' "$c" 2>/dev/null || true)"
    echo "${status:-unknown}"
}

wait_healthy() { # wait_healthy <container> <timeout-secs>
    local c="$1" timeout="$2" waited=0 status
    while [ "$waited" -lt "$timeout" ]; do
        status="$(health_of "$c")"
        case "$status" in
            healthy) return 0 ;;
            unhealthy)
                echo "container $c became unhealthy" >&2
                return 1
                ;;
        esac
        sleep 3
        waited=$((waited + 3))
    done
    echo "timeout waiting for $c (last status: $(health_of "$c"))" >&2
    return 1
}

echo "==> Compose smoke test (${COMPOSE[*]}, project ${PROJECT})"
echo "    ports: frontend=${FRONTEND_HOST_PORT} backend=${BACKEND_HOST_PORT} postgres=${PG_HOST_PORT} redis=${REDIS_HOST_PORT}"

echo "==> Building backend + frontend images"
if ! compose build backend frontend >/tmp/catalyst-smoke-build.log 2>&1; then
    echo "  FAIL: image build failed" >&2
    tail -60 /tmp/catalyst-smoke-build.log >&2 || true
    exit 1
fi
pass "backend + frontend images built"

echo "==> Starting the stack"
if ! compose_timeout 420 up -d postgres redis backend frontend >/tmp/catalyst-smoke-up.log 2>&1; then
    echo "  FAIL: compose up failed" >&2
    tail -80 /tmp/catalyst-smoke-up.log >&2 || true
    compose logs --tail=80 >&2 || true
    exit 1
fi
pass "compose stack started"

# Backend runs migrations on first boot; frontend depends_on backend healthy.
BACKEND_CONTAINER="$(service_container backend)"
FRONTEND_CONTAINER="$(service_container frontend)"
if wait_healthy "$BACKEND_CONTAINER" 240; then
    pass "backend container reports healthy"
else
    fail "backend container did not become healthy"
    compose logs --tail=120 backend >&2 || true
fi
if wait_healthy "$FRONTEND_CONTAINER" 120; then
    pass "frontend container reports healthy (compose healthcheck passes)"
else
    fail "frontend container did not become healthy"
    compose logs --tail=80 frontend >&2 || true
fi

BASE_URL="http://127.0.0.1:${FRONTEND_HOST_PORT}"
HEALTH_BACKEND_URL="http://127.0.0.1:${BACKEND_HOST_PORT}"

# Backend direct health endpoint.
if curl -fsS --max-time 10 "${HEALTH_BACKEND_URL}/health" | grep -q '"status"'; then
    pass "backend /health responds with status JSON"
else
    fail "backend /health did not respond as expected"
fi

# Backend healthcheck command works inside the container.
if "$RUNTIME" exec "$BACKEND_CONTAINER" curl -sf http://localhost:3000/health >/dev/null 2>&1; then
    pass "backend image healthcheck command (curl) works"
else
    fail "backend image healthcheck command failed"
fi

# Frontend healthcheck command works inside the container (busybox wget; curl
# is not installed in the nginx runtime image).
if "$RUNTIME" exec "$FRONTEND_CONTAINER" wget -q -O /dev/null http://127.0.0.1:8080/ >/dev/null 2>&1; then
    pass "frontend image healthcheck command (wget) works"
else
    fail "frontend image healthcheck command (wget) failed"
fi

# Root document.
INDEX_HTML="$(curl -fsS --max-time 10 "${BASE_URL}/")"
if printf '%s' "$INDEX_HTML" | grep -qi '<!doctype html>'; then
    pass "frontend serves HTML at /"
else
    fail "frontend did not serve HTML at /"
fi

# Find one built JS asset referenced by index.html.
ASSET_PATH="$(printf '%s' "$INDEX_HTML" | grep -oE '/assets/[^"'"'"']+\.js' | head -1 || true)"
if [[ -z "$ASSET_PATH" ]]; then
    fail "could not find a /assets/*.js bundle in index.html"
else
    if curl -fsS --max-time 10 "${BASE_URL}${ASSET_PATH}" >/dev/null; then
        pass "built JS asset served (${ASSET_PATH})"
    else
        fail "built JS asset not served (${ASSET_PATH})"
    fi
fi

assert_security_headers() { # assert_security_headers <path> <label> [extra curl args...]
    local path="$1" label="$2"; shift 2
    local headers header
    headers="$(curl -sS --max-time 10 -D - -o /dev/null "$@" "${BASE_URL}${path}" || true)"
    if [[ -z "$headers" ]]; then
        fail "${label}: no response headers for ${path}"
        return 0
    fi
    for header in content-security-policy x-content-type-options x-frame-options \
                  referrer-policy permissions-policy cross-origin-opener-policy \
                  cross-origin-resource-policy origin-agent-cluster; do
        if printf '%s' "$headers" | grep -qi "^${header}:"; then
            pass "${label}: ${header} header present"
        else
            fail "${label}: ${header} header MISSING on ${path}"
        fi
    done
    if printf '%s' "$headers" | grep -qi '^x-content-type-options: *nosniff'; then
        pass "${label}: nosniff value correct"
    else
        fail "${label}: X-Content-Type-Options is not nosniff"
    fi
    if printf '%s' "$headers" | grep -qi "^content-security-policy:.*default-src 'self'"; then
        pass "${label}: CSP blocks foreign scripts"
    else
        fail "${label}: CSP missing default-src 'self'"
    fi
}

assert_security_headers "/" "GET /"
assert_security_headers "/index.html" "GET /index.html"
if [[ -n "$ASSET_PATH" ]]; then
    assert_security_headers "$ASSET_PATH" "GET /assets/*.js"
fi
assert_security_headers "/sw.js" "GET /sw.js"
assert_security_headers "/api/deploy/" "GET /api/deploy/"

# HSTS is emitted only behind a TLS-terminating proxy.
TLS_HEADERS="$(curl -sS --max-time 10 -D - -o /dev/null \
    -H 'X-Forwarded-Proto: https' "${BASE_URL}/" || true)"
if printf '%s' "$TLS_HEADERS" | grep -qi '^strict-transport-security: *max-age='; then
    pass "HSTS present when X-Forwarded-Proto is https"
else
    fail "HSTS missing behind a TLS proxy"
fi
PLAIN_HEADERS="$(curl -sS --max-time 10 -D - -o /dev/null "${BASE_URL}/" || true)"
if printf '%s' "$PLAIN_HEADERS" | grep -qi '^strict-transport-security:'; then
    fail "HSTS emitted on plain HTTP"
else
    pass "HSTS not emitted on plain HTTP"
fi

# Backend proxy path /health must not fall through to the SPA index.html.
if curl -fsS --max-time 10 "${BASE_URL}/health" | grep -q '"status"'; then
    pass "nginx proxies /health to the backend"
else
    fail "nginx /health did not proxy to the backend"
fi

echo ""
echo "compose-smoke: $PASS passed, $FAIL failed"
exit "$FAIL"
