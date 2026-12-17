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
#   <- {"action":"update"}   (exactly this; any other key is rejected — review S6)
#   -> {"status":"accepted"}
#   -> {"status":"pulling"|"restarting"|"progress","message":"..."}
#   -> {"status":"completed"} | {"status":"failed","message":"<fixed, stage-based text>"}
#
# systemd runs one instance per connection (Accept=yes), stdin/stdout bound to
# the accepted socket, so this script handles exactly one request.
#
# Compose overlays (audit A5): the ordered compose file list comes from
# CATALYST_COMPOSE_FILES (colon-separated, persisted by install.sh), then
# AUTO_UPDATE_DOCKER_COMPOSE_PATH (env or .env, comma-separated), then
# COMPOSE_FILE (colon-separated, Compose convention), then the base
# docker-compose.yml. Every file is passed with its own -f in order, so a TLS
# overlay (or docker-compose.host-update.yml itself) is not dropped on Update.
#
# Install: see install.sh next to this file (or the README).
# =============================================================================
set -euo pipefail

COMPOSE_DIR="${CATALYST_COMPOSE_DIR:-/opt/catalyst-docker}"
UPDATE_SCRIPT="${COMPOSE_DIR}/update.sh"
STATE_DIR="${CATALYST_UPDATE_STATE_DIR:-/var/lib/catalyst-update}"
KEEP_DUMPS="${CATALYST_UPDATE_KEEP_DUMPS:-5}"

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

env_from_file() { # env_from_file <KEY>: read KEY=value from compose dir .env
    local key="$1" file="${COMPOSE_DIR}/.env"
    [[ -f "$file" ]] || return 0
    sed -n "s/^[[:space:]]*${key}=//p" "$file" | head -n 1
}

# Resolve the ordered compose file list (see the header comment).
resolve_compose_files() {
    local raw entry
    local -a entries=()
    if [[ -n "${CATALYST_COMPOSE_FILES:-}" ]]; then
        raw="$CATALYST_COMPOSE_FILES"
        IFS=':' read -r -a entries <<< "$raw"
    elif [[ -n "${AUTO_UPDATE_DOCKER_COMPOSE_PATH:-}" ]]; then
        IFS=',' read -r -a entries <<< "$AUTO_UPDATE_DOCKER_COMPOSE_PATH"
    elif [[ -n "$(env_from_file AUTO_UPDATE_DOCKER_COMPOSE_PATH)" ]]; then
        IFS=',' read -r -a entries <<< "$(env_from_file AUTO_UPDATE_DOCKER_COMPOSE_PATH)"
    elif [[ -n "${COMPOSE_FILE:-}" ]]; then
        IFS=':' read -r -a entries <<< "$COMPOSE_FILE"
    else
        entries=("${COMPOSE_DIR}/docker-compose.yml")
    fi
    COMPOSE_FILES=()
    for entry in "${entries[@]}"; do
        [[ -z "$entry" ]] && continue
        if [[ "$entry" != /* ]]; then
            entry="${COMPOSE_DIR}/${entry}"
        fi
        COMPOSE_FILES+=("$entry")
    done
    if [[ "${#COMPOSE_FILES[@]}" -eq 0 ]]; then
        COMPOSE_FILES=("${COMPOSE_DIR}/docker-compose.yml")
    fi
}

# Request parsing (security review S6): at most 1 KiB, read within 5 s, one
# JSON object whose ONLY key is "action" with the value "update". The backend
# can no longer choose a release; the host resolves it.
request=""
request="$(timeout 5 head -c 1025 2>/dev/null | head -n 1)" || true
[[ -n "$request" ]] || fail "empty request"
(( ${#request} <= 1024 )) || fail "request too large"
compact="${request//[[:space:]]/}"
[[ "$compact" == '{"action":"update"}' ]] || fail "unsupported request"
release=""

if command -v docker >/dev/null 2>&1 && docker compose version >/dev/null 2>&1; then
    COMPOSE_CMD=(docker compose)
elif command -v docker-compose >/dev/null 2>&1; then
    COMPOSE_CMD=(docker-compose)
elif command -v docker >/dev/null 2>&1; then
    COMPOSE_CMD=(docker compose)
else
    fail "docker CLI is not installed on the host"
fi
[[ -f "$UPDATE_SCRIPT" ]] || fail "update.sh not found in ${COMPOSE_DIR}"
[[ -f "${COMPOSE_DIR}/docker-compose.yml" ]] || fail "docker-compose.yml not found in ${COMPOSE_DIR}"

resolve_compose_files
for f in "${COMPOSE_FILES[@]}"; do
    [[ -f "$f" ]] || fail "compose file not found: ${f}"
done

COMPOSE_ARGS=()
for f in "${COMPOSE_FILES[@]}"; do
    COMPOSE_ARGS+=(-f "$f")
done

compose() {
    "${COMPOSE_CMD[@]}" "${COMPOSE_ARGS[@]}" --project-directory "$COMPOSE_DIR" "$@"
}

install -d -m 0700 "$STATE_DIR"
chmod 700 "$STATE_DIR" 2>/dev/null || true
logger_file="${STATE_DIR}/update.log"
: > "$logger_file"
chmod 600 "$logger_file" 2>/dev/null || true

log() { printf '%s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*" >> "$logger_file"; }

run_step() { # run_step <label> <cmd...>
    local label="$1"; shift
    log "${label}: $*"
    frame progress message "$label"
    if ! "$@" >>"$logger_file" 2>&1; then
        # Never echo raw command output to the client (review S8).
        fail "${label} failed; see ${logger_file} on the host"
    fi
}

prune_old_dumps() {
    local count remove i
    local -a dumps=()
    mapfile -t dumps < <(find "$STATE_DIR" -maxdepth 1 -mindepth 1 -type f \
        -name 'pre-update-*.sql' -printf '%f\n' 2>/dev/null | sort)
    count="${#dumps[@]}"
    if [[ "$count" -gt "$KEEP_DUMPS" ]]; then
        remove=$((count - KEEP_DUMPS))
        for ((i = 0; i < remove; i++)); do
            rm -f "${STATE_DIR:?}/${dumps[$i]}"
            log "Pruned old database dump: ${dumps[$i]}"
        done
    fi
}

# Pre-upgrade database backup (audit P3): pg_dump the running Postgres before
# recreating containers, aborting the update when the dump fails. Skips when
# Postgres is not running (no data to preserve on a fresh/stopped stack).
backup_database() {
    if ! compose exec -T postgres sh -c 'true' >/dev/null 2>&1; then
        log "Postgres service not running — skipping pre-update database backup"
        return 0
    fi
    local ts pg_user pg_db dump_file
    ts="$(date -u +%Y%m%d-%H%M%S)"
    pg_user="$(env_from_file POSTGRES_USER)"
    pg_db="$(env_from_file POSTGRES_DB)"
    pg_user="${pg_user:-catalyst}"
    pg_db="${pg_db:-catalyst_db}"
    dump_file="${STATE_DIR}/pre-update-${ts}.sql"
    frame progress message "Backing up the database"
    if ! (
        umask 077
        compose exec -T postgres pg_dump -U "$pg_user" -d "$pg_db" --clean --if-exists > "$dump_file"
    ) >>"$logger_file" 2>&1; then
        rm -f "$dump_file"
        fail "Pre-update database backup failed — aborting update"
    fi
    if [[ ! -s "$dump_file" ]]; then
        rm -f "$dump_file"
        fail "Pre-update database backup failed — aborting update"
    fi
    chmod 600 "$dump_file" 2>/dev/null || true
    log "Database backup saved to ${dump_file}"
    prune_old_dumps
}

# Security review S2: root executes update.sh and reads .env / compose files
# (a compose file can bind-mount /). Each must be root-owned and not
# group/world-writable, and so must every parent directory.
assert_root_owned() { # assert_root_owned <path>
    local path="$1" owner mode
    while :; do
        [[ -e "$path" ]] || { path="$(dirname "$path")"; continue; }
        owner="$(stat -c '%u' "$path")"
        mode="$(stat -c '%a' "$path")"
        if [[ "$owner" != "0" ]]; then
            fail "refusing to run: ${path} must be owned by root"
        fi
        if (( (8#$mode & 8#022) != 0 )); then
            fail "refusing to run: ${path} must not be group/world-writable"
        fi
        [[ "$path" == "/" ]] && break
        path="$(dirname "$path")"
    done
}
for checked in "$UPDATE_SCRIPT" "${COMPOSE_DIR}/.env" "${COMPOSE_FILES[@]}"; do
    [[ -e "$checked" ]] && assert_root_owned "$checked"
done

# Security review S7/S14: one update at a time (shared with update.sh and the
# timer), plus a cooldown so a client cannot loop snapshot + dump + restart.
LOCK_FILE="${STATE_DIR}/update.lock"
COOLDOWN_SECONDS="${CATALYST_UPDATE_COOLDOWN_SECONDS:-600}"
exec 9>"$LOCK_FILE"
flock -n 9 || fail "another update is already running"
last_attempt_file="${STATE_DIR}/last-attempt"
if [[ -f "$last_attempt_file" ]]; then
    last="$(cat "$last_attempt_file" 2>/dev/null || echo 0)"
    [[ "$last" =~ ^[0-9]+$ ]] || last=0
    if (( $(date +%s) - last < COOLDOWN_SECONDS )); then
        fail "rate limited: wait before requesting another update"
    fi
fi
date +%s > "$last_attempt_file"

# Refuse to start a dump on a nearly full disk (review S7).
avail_kb="$(df -Pk "$STATE_DIR" | awk 'NR==2 {print $4}')"
if [[ "$avail_kb" =~ ^[0-9]+$ ]] && (( avail_kb < 1048576 )); then
    fail "less than 1 GiB free in ${STATE_DIR}; update aborted"
fi

frame accepted
log "Update request received (release: ${release:-installed release})"
log "Compose files: ${COMPOSE_FILES[*]}"

if [[ -n "$release" ]]; then
    run_step "Updating stack files to ${release}" bash "$UPDATE_SCRIPT" --version "$release" --compose-dir "$COMPOSE_DIR"
else
    run_step "Updating stack files" bash "$UPDATE_SCRIPT" --compose-dir "$COMPOSE_DIR"
fi

# Validate the merged overlay list before touching containers (audit A5).
run_step "Validating compose config" compose config -q

frame pulling message "Pulling Catalyst images"
run_step "Pulling images" compose pull

backup_database

# This recreates the backend container, dropping the caller's connection. The
# next backend process confirms which release is actually running (#393).
frame restarting message "Recreating the Catalyst containers"
run_step "Recreating containers" compose up -d

frame completed release "${release:-installed release}"
log "Update finished"
