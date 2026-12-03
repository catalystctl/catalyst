#!/usr/bin/env bash
# =============================================================================
# Catalyst — host update service (socket-activated)
#
# Gives the panel an Update button WITHOUT mounting /var/run/docker.sock into
# the web-facing backend (issue #437). The backend may only ask for one
# operation — "update this installation" — and read its progress; the command,
# files and arguments are chosen here, by the operator-owned stack.
#
# Protocol (one request line in, newline-delimited status frames out):
#   <- {"action":"update","release":"v1.94.0"}   (release optional)
#   -> {"status":"accepted"}
#   -> {"status":"pulling"|"restarting"|"progress","message":"..."}
#   -> {"status":"completed","release":"..."} | {"status":"failed","message":"..."}
#
# systemd runs one instance per connection (Accept=yes), stdin/stdout bound to
# the accepted socket, so this script handles exactly one request.
#
# Install: see install.sh next to this file (or the README).
# =============================================================================
set -euo pipefail

COMPOSE_DIR="${CATALYST_COMPOSE_DIR:-/opt/catalyst-docker}"
UPDATE_SCRIPT="${COMPOSE_DIR}/update.sh"
STATE_DIR="${CATALYST_UPDATE_STATE_DIR:-/var/lib/catalyst-update}"

json_string() {
    # Minimal JSON string escaping for one line of text.
    local value="$1"
    value="${value//\\/\\\\}"
    value="${value//\"/\\\"}"
    value="${value//$'\n'/ }"
    value="${value//$'\r'/ }"
    value="${value//$'\t'/ }"
    printf '%s' "$value"
}

frame() { # frame <status> [key value]...
    local status="$1"; shift
    local payload="{\"status\":\"${status}\""
    while [[ $# -gt 1 ]]; do
        payload+=",\"$1\":\"$(json_string "$2")\""
        shift 2
    done
    printf '%s}\n' "$payload"
}

fail() {
    frame failed message "$1"
    exit 1
}

# Only plain release tags (v1.2.3 / 1.2.3) are accepted. The backend never gets
# to choose a command, a path or a compose file — just the release it asked for.
valid_release() {
    [[ "${1:-}" =~ ^v?[0-9]+\.[0-9]+\.[0-9]+$ ]]
}

request=""
IFS= read -r request || true
[[ -n "$request" ]] || fail "empty request"

action="$(printf '%s' "$request" | sed -n 's/.*"action"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p')"
release="$(printf '%s' "$request" | sed -n 's/.*"release"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p')"

[[ "$action" == "update" ]] || fail "unsupported action"
if [[ -n "$release" ]] && ! valid_release "$release"; then
    fail "unsupported release reference"
fi

command -v docker >/dev/null 2>&1 || fail "docker CLI is not installed on the host"
[[ -f "$UPDATE_SCRIPT" ]] || fail "update.sh not found in ${COMPOSE_DIR}"
[[ -f "${COMPOSE_DIR}/docker-compose.yml" ]] || fail "docker-compose.yml not found in ${COMPOSE_DIR}"

mkdir -p "$STATE_DIR"
logger_file="${STATE_DIR}/update.log"
: > "$logger_file"

log() { printf '%s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*" >> "$logger_file"; }

run_step() { # run_step <label> <cmd...>
    local label="$1"; shift
    log "${label}: $*"
    frame progress message "$label"
    if ! "$@" >>"$logger_file" 2>&1; then
        local tail_line
        tail_line="$(tail -n 5 "$logger_file" | tr '\n' ' ')"
        fail "${label} failed: ${tail_line}"
    fi
}

frame accepted
log "Update request received (release: ${release:-installed release})"

if [[ -n "$release" ]]; then
    run_step "Updating stack files to ${release}" bash "$UPDATE_SCRIPT" --version "$release" --compose-dir "$COMPOSE_DIR"
else
    run_step "Updating stack files" bash "$UPDATE_SCRIPT" --compose-dir "$COMPOSE_DIR"
fi

frame pulling message "Pulling Catalyst images"
run_step "Pulling images" docker compose -f "${COMPOSE_DIR}/docker-compose.yml" --project-directory "$COMPOSE_DIR" pull

# This recreates the backend container, dropping the caller's connection. The
# next backend process confirms which release is actually running (#393).
frame restarting message "Recreating the Catalyst containers"
run_step "Recreating containers" docker compose -f "${COMPOSE_DIR}/docker-compose.yml" --project-directory "$COMPOSE_DIR" up -d

frame completed release "${release:-installed release}"
log "Update finished"
