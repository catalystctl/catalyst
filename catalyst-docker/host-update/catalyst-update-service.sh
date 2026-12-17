#!/usr/bin/env bash
# =============================================================================
# Catalyst — host update service
#
# One root-owned updater with two triggers, so the backend never needs
# /var/run/docker.sock (issue #437):
#   --serve   one request on the systemd socket (panel "Trigger Update")
#   --apply   catalyst-update.timer (automatic updates)
#   --status  print the sanitized public state as JSON
#
# Socket protocol (one request line in, newline-delimited frames out):
#   <- {"action":"update"} | {"action":"status"}   (any other key is rejected)
#   -> {"status":"accepted","from":"1.97.1","target":"1.97.2"}
#   -> {"status":"progress"|"pulling"|"restarting","message":"..."}
#   -> {"status":"completed","target":"..."} | {"status":"up-to-date"}
#   -> {"status":"busy"|"deferred"|"failed","message":"<fixed text>"}
#   -> {"status":"state", ...public state...}       (status action)
#
# Security model (plan §14): the host — never the backend — chooses the target
# release and reads the current version from host-owned pins (S4). Every input
# root executes must be root-owned (S2). Release provenance is verified (S3).
# Frames carry fixed messages, never raw command output (S8).
# =============================================================================
set -euo pipefail
trap '' PIPE  # the backend container is recreated mid-run; keep going (trap list)

CONFIG_FILE="/etc/catalyst-update/config"
if [[ -z "${CATALYST_COMPOSE_DIR:-}" && -f "$CONFIG_FILE" && "$(stat -c '%u' "$CONFIG_FILE")" == "0" ]]; then
    # shellcheck disable=SC1090
    . "$CONFIG_FILE"
fi

REPO="catalystctl/catalyst"
COMPOSE_DIR="${CATALYST_COMPOSE_DIR:-/opt/catalyst-docker}"
UPDATE_SCRIPT="${COMPOSE_DIR}/update.sh"
STATE_DIR="${CATALYST_UPDATE_STATE_DIR:-/var/lib/catalyst-update}"
PUBLIC_DIR="${CATALYST_UPDATE_PUBLIC_DIR:-/run/catalyst-update-state}"
BACKUP_KEEP="${CATALYST_UPDATE_BACKUP_KEEP:-5}"
MIN_AGE_HOURS="${CATALYST_UPDATE_MIN_AGE_HOURS:-24}"
ALLOW_MAJOR="${CATALYST_UPDATE_ALLOW_MAJOR:-0}"
VERIFY_ATTESTATION="${CATALYST_UPDATE_VERIFY_ATTESTATION:-auto}"
HEALTH_TIMEOUT="${CATALYST_UPDATE_HEALTH_TIMEOUT_SECONDS:-180}"
HEALTH_URL="${CATALYST_UPDATE_HEALTH_URL:-}"
COOLDOWN_SECONDS="${CATALYST_UPDATE_COOLDOWN_SECONDS:-600}"
# Stop the S2 ownership walk here (tests only; production leaves it at /).
TRUST_ANCHOR="${CATALYST_UPDATE_TRUST_ANCHOR:-/}"
MODE_NAME="${CATALYST_UPDATE_MODE:-socket}"
TOKEN_FILE="${CATALYST_UPDATE_GH_TOKEN_FILE:-/etc/catalyst-update/gh-token}"
GH_BIN="${CATALYST_UPDATE_GH_BIN:-gh}"

ACTION="serve"
TRIGGER="socket"
LEVEL=""
case "${1:-}" in
    --apply)  ACTION="apply"; TRIGGER="timer" ;;
    --status) ACTION="status" ;;
    --serve|"") ACTION="serve" ;;
    *) echo "usage: $0 [--serve|--apply|--status]" >&2; exit 2 ;;
esac

# ── Output helpers ──────────────────────────────────────────────────────────
json_string() {
    local v="$1"
    v="${v//\\/\\\\}"; v="${v//\"/\\\"}"
    v="${v//$'\n'/ }"; v="${v//$'\r'/ }"; v="${v//$'\t'/ }"
    printf '%s' "$v"
}

frame() { # frame <status> [key value]...  (socket only; write errors ignored)
    [[ "$ACTION" == "serve" ]] || return 0
    local status="$1"; shift
    local payload="{\"status\":\"${status}\""
    while [[ $# -gt 1 ]]; do
        payload+=",\"$1\":\"$(json_string "$2")\""
        shift 2
    done
    printf '%s}\n' "$payload" 2>/dev/null || true
}

LOG_FILE="${STATE_DIR}/update.log"
log() { printf '%s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*" >> "$LOG_FILE" 2>/dev/null || true; }

# ── State (private 0600 + sanitized public copy, review S9) ────────────────
RUN_STATUS="idle"; RUN_FROM=""; RUN_TARGET=""; RUN_STARTED=""; RUN_FINISHED=""
RUN_MESSAGE=""; RUN_STAGE=""; RUN_BACKUP=""
CHECK_AT=""; CHECK_CURRENT=""; CHECK_LATEST=""; CHECK_PUBLISHED=""; CHECK_OUTCOME=""; CHECK_REASON=""

state_json() { # state_json <public:0|1>
    local backup="$RUN_BACKUP"
    [[ "$1" == "1" ]] && backup="${RUN_BACKUP##*/}"  # timestamp only in public copy
    printf '{"mode":"%s","lastCheck":{"at":"%s","currentVersion":"%s","latestVersion":"%s","publishedAt":"%s","outcome":"%s","reason":"%s"},"lastRun":{"status":"%s","trigger":"%s","fromVersion":"%s","targetVersion":"%s","startedAt":"%s","finishedAt":"%s","backup":"%s","message":"%s","failureStage":"%s"}}\n' \
        "$(json_string "$MODE_NAME")" "$CHECK_AT" "$CHECK_CURRENT" "$CHECK_LATEST" "$CHECK_PUBLISHED" \
        "$CHECK_OUTCOME" "$CHECK_REASON" "$RUN_STATUS" "$TRIGGER" "$RUN_FROM" "$RUN_TARGET" \
        "$RUN_STARTED" "$RUN_FINISHED" "$(json_string "$backup")" "$(json_string "$RUN_MESSAGE")" "$RUN_STAGE"
}

write_atomic() { # write_atomic <file> <mode> <content>
    local tmp
    tmp="$(mktemp "$(dirname "$1")/.state.XXXXXX")"
    printf '%s' "$3" > "$tmp"
    chmod "$2" "$tmp"
    mv -f "$tmp" "$1"
}

save_state() {
    write_atomic "${STATE_DIR}/state.json" 0600 "$(state_json 0)" 2>/dev/null || true
    if [[ -d "$PUBLIC_DIR" ]]; then
        write_atomic "${PUBLIC_DIR}/state.json" 0644 "$(state_json 1)" 2>/dev/null || true
    fi
}

load_state() { # restore lastCheck/lastRun scalars from the private state
    local f="${STATE_DIR}/state.json" k
    [[ -f "$f" ]] || return 0
    get() { sed -n "s/.*\"$1\":\"\([^\"]*\)\".*/\1/p" "$f" | head -n1; }
    for k in RUN_STATUS:status RUN_FROM:fromVersion RUN_TARGET:targetVersion RUN_STARTED:startedAt \
             RUN_FINISHED:finishedAt RUN_STAGE:failureStage CHECK_AT:at CHECK_CURRENT:currentVersion \
             CHECK_LATEST:latestVersion CHECK_PUBLISHED:publishedAt CHECK_OUTCOME:outcome; do
        printf -v "${k%%:*}" '%s' "$(get "${k#*:}")"
    done
}

finish() { # finish <status> <message> [stage]
    RUN_STATUS="$1"; RUN_MESSAGE="$2"; RUN_STAGE="${3:-}"
    RUN_FINISHED="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
    save_state
    log "Run ${RUN_STATUS}: ${RUN_MESSAGE}${RUN_STAGE:+ (stage ${RUN_STAGE})}"
    case "$1" in
        completed) frame completed target "$RUN_TARGET" message "$2" ;;
        failed)    frame failed message "$2" failureStage "$RUN_STAGE" ;;
        *)         frame "$1" message "$2" ;;
    esac
    [[ "$1" == "failed" && "$ACTION" == "apply" ]] && exit 1
    exit 0
}

reject() { frame failed message "$1"; exit 1; }   # protocol errors: no state change

# ── --status / request parsing ──────────────────────────────────────────────
install -d -m 0700 "$STATE_DIR"
if [[ "$ACTION" == "status" ]]; then
    if [[ -f "${STATE_DIR}/state.json" ]]; then load_state; fi
    state_json 1
    exit 0
fi

if [[ "$ACTION" == "serve" ]]; then
    # Read one line and stop at the newline. The client keeps the connection
    # open while it waits for frames, so an EOF-driven reader (`head -c ...`)
    # blocked until its timeout and lost the buffered line when it was killed.
    # `read -n 1025` bounds the line too, so the size check below still applies.
    request=""
    IFS= read -r -t 5 -n 1025 request || true
    [[ -n "$request" ]] || reject "empty request"
    (( ${#request} <= 1024 )) || reject "request too large"
    compact="${request//[[:space:]]/}"
    case "$compact" in
        '{"action":"update"}') ;;
        '{"action":"update","level":"patch"}') LEVEL="patch" ;;
        '{"action":"update","level":"minor"}') LEVEL="minor" ;;
        '{"action":"update","level":"major"}') LEVEL="major" ;;
        '{"action":"status"}')
            load_state
            body="$(state_json 1)"
            printf '{"status":"state",%s\n' "${body#\{}" 2>/dev/null || true
            exit 0 ;;
        *) reject "unsupported request" ;;
    esac
fi

# ── Preflight ───────────────────────────────────────────────────────────────
if command -v docker >/dev/null 2>&1 && docker compose version >/dev/null 2>&1; then
    COMPOSE_CMD=(docker compose)
elif command -v docker-compose >/dev/null 2>&1; then
    COMPOSE_CMD=(docker-compose)
else
    reject "docker compose is not installed on the host"
fi
[[ -f "$UPDATE_SCRIPT" ]] || reject "update.sh not found in the compose directory"

COMPOSE_FILES=()
IFS=':' read -r -a _files <<< "${CATALYST_COMPOSE_FILES:-${COMPOSE_DIR}/docker-compose.yml}"
for f in "${_files[@]}"; do
    [[ -z "$f" ]] && continue
    [[ "$f" == /* ]] || f="${COMPOSE_DIR}/${f}"
    [[ -f "$f" ]] || reject "a configured compose file is missing"
    COMPOSE_FILES+=("$f")
done
COMPOSE_ARGS=()
for f in "${COMPOSE_FILES[@]}"; do COMPOSE_ARGS+=(-f "$f"); done
compose() { "${COMPOSE_CMD[@]}" "${COMPOSE_ARGS[@]}" --project-directory "$COMPOSE_DIR" "$@"; }

env_get() { sed -n "s/^[[:space:]]*$1=//p" "${COMPOSE_DIR}/.env" 2>/dev/null | head -n1 | tr -d '"'"'"; }

# S2: root executes/reads these, so each path and its parents must be root-owned
# and not group/world-writable.
assert_root_owned() {
    local path="$1" owner mode
    while :; do
        if [[ -e "$path" ]]; then
            owner="$(stat -c '%u' "$path")"; mode="$(stat -c '%a' "$path")"
            [[ "$owner" == "0" ]] || reject "refusing to run: ${path} must be owned by root"
            (( (8#$mode & 8#022) == 0 )) || reject "refusing to run: ${path} must not be group/world-writable"
        fi
        [[ "$path" == "/" || "$path" == "$TRUST_ANCHOR" ]] && break
        path="$(dirname "$path")"
    done
}
for checked in "$UPDATE_SCRIPT" "${COMPOSE_DIR}/.env" "${COMPOSE_DIR}/host-update" "${COMPOSE_FILES[@]}"; do
    [[ -e "$checked" ]] && assert_root_owned "$checked"
done

# S7/S14: one update at a time, shared with update.sh and both triggers.
exec 9>"${STATE_DIR}/update.lock"
if ! flock -n 9; then
    [[ "$ACTION" == "apply" ]] && { log "Timer run skipped: another update is running"; exit 0; }
    frame busy message "Another update is already running"
    exit 0
fi
export CATALYST_UPDATE_LOCK_HELD=1

: > "$LOG_FILE"; chmod 600 "$LOG_FILE"
load_state
RUN_STARTED="$(date -u +%Y-%m-%dT%H:%M:%SZ)"; RUN_BACKUP=""; RUN_STAGE=""

if [[ "$ACTION" == "serve" ]]; then
    last="$(cat "${STATE_DIR}/last-attempt" 2>/dev/null || echo 0)"
    [[ "$last" =~ ^[0-9]+$ ]] || last=0
    if (( $(date +%s) - last < COOLDOWN_SECONDS )); then
        frame busy message "An update was attempted recently; try again in a few minutes"
        exit 0
    fi
fi

# ── Versions (S4: host-owned current version) ───────────────────────────────
semver_core() { [[ "$1" =~ ^v?([0-9]+)\.([0-9]+)\.([0-9]+)$ ]] && printf '%s.%s.%s' "${BASH_REMATCH[1]}" "${BASH_REMATCH[2]}" "${BASH_REMATCH[3]}"; }
version_gt() { [[ "$1" != "$2" && "$(printf '%s\n%s\n' "$1" "$2" | sort -V | tail -n1)" == "$1" ]]; }

CURRENT="$(semver_core "$(env_get CATALYST_INSTALL_VERSION)")" || CURRENT=""
if [[ -z "$CURRENT" ]]; then
    # Branch installs leave the pin empty: use the running backend image's
    # OCI version label (host-side docker inspect, not the backend's /health).
    backend_id="$(compose ps -q backend 2>/dev/null | head -n1)"
    if [[ -n "$backend_id" ]]; then
        label="$(docker inspect -f '{{ index .Config.Labels "org.opencontainers.image.version" }}' "$backend_id" 2>/dev/null || true)"
        CURRENT="$(semver_core "$label")" || CURRENT=""
        [[ -n "$CURRENT" ]] && log "Current version from the running image label: ${CURRENT}"
    fi
fi
[[ -n "$CURRENT" ]] || finish failed "Could not determine the installed release from the host pins (CATALYST_INSTALL_VERSION)" preflight

curl_github() { # S10: token is read from a 0600 file and passed via stdin, never argv
    if [[ -f "$TOKEN_FILE" && "$(stat -c '%u:%a' "$TOKEN_FILE")" == "0:600" ]]; then
        printf 'header = "Authorization: Bearer %s"\n' "$(tr -d '[:space:]' < "$TOKEN_FILE")" |
            curl -fsS --max-time 10 -K - "$1"
    else
        curl -fsS --max-time 10 "$1"
    fi
}

# ── Release selection (S4/S6: only the host picks the target) ───────────────
# The releases LIST (not /latest) so an explicit level can stay on a version
# line: patch = same major.minor, minor = same major, major = newest overall.
# GitHub may return either pretty-printed or minified JSON (both seen in the
# wild), so collapse whitespace first and match tag_name..published_at within
# each release's scalar field run; only published stable tags are emitted.
parse_stable_releases() {
    tr '\n\r' '  ' | awk '
      {
        rest = $0
        while (match(rest, /"tag_name"[[:space:]]*:[[:space:]]*"[^"]*"[^{}]*"published_at"[[:space:]]*:[[:space:]]*"[^"]*"/)) {
          seg = substr(rest, RSTART, RLENGTH)
          rest = substr(rest, RSTART + RLENGTH)
          tag = seg; sub(/^"tag_name"[[:space:]]*:[[:space:]]*"/, "", tag); sub(/".*$/, "", tag)
          pub = seg; sub(/^.*"published_at"[[:space:]]*:[[:space:]]*"/, "", pub); sub(/".*$/, "", pub)
          if (seg ~ /"draft"[[:space:]]*:[[:space:]]*true/ || seg ~ /"prerelease"[[:space:]]*:[[:space:]]*true/) continue
          print tag "\t" pub
        }
      }
    '
}

releases_json=""
fetch_attempt=0
while :; do
    fetch_attempt=$((fetch_attempt + 1))
    if releases_json="$(curl_github "https://api.github.com/repos/${REPO}/releases?per_page=100" 2>>"$LOG_FILE")" &&
       [[ "$releases_json" =~ ^[[:space:]]*\[ ]]; then
        break
    fi
    releases_json=""
    (( fetch_attempt >= 3 )) && finish failed "Could not read the release list from GitHub" preflight
    sleep 2
done

candidates=()
while IFS=$'\t' read -r rtag rpub; do
    [[ -n "$rtag" ]] || continue
    rv="$(semver_core "$rtag")" || continue
    candidates+=("${rv}"$'\t'"${rtag}"$'\t'"${rpub}")
done < <(printf '%s\n' "$releases_json" | parse_stable_releases)
(( ${#candidates[@]} > 0 )) || finish failed "The latest release is not a stable version" preflight

current_major="${CURRENT%%.*}"
current_rest="${CURRENT#*.}"
current_minor="${current_rest%%.*}"
best_patch=""; best_minor=""; best_major=""
best_patch_pub=""; best_minor_pub=""; best_major_pub=""
while IFS=$'\t' read -r rv rtag rpub; do
    version_gt "$rv" "$CURRENT" || continue
    rmajor="${rv%%.*}"; rrest="${rv#*.}"; rminor="${rrest%%.*}"
    if [[ -z "$best_major" ]]; then best_major="$rv"; best_major_pub="$rpub"; fi
    if [[ -z "$best_minor" && "$rmajor" == "$current_major" ]]; then best_minor="$rv"; best_minor_pub="$rpub"; fi
    if [[ -z "$best_patch" && "$rmajor" == "$current_major" && "$rminor" == "$current_minor" ]]; then best_patch="$rv"; best_patch_pub="$rpub"; fi
done < <(printf '%s\n' "${candidates[@]}" | LC_ALL=C sort -t $'\t' -k1,1 -V -r)

case "$LEVEL" in
    patch) TARGET="$best_patch"; published="$best_patch_pub"
           upmsg="Already running the latest patch release for ${current_major}.${current_minor} (${CURRENT})" ;;
    minor) TARGET="$best_minor"; published="$best_minor_pub"
           upmsg="Already running the latest release in the ${current_major}.x line (${CURRENT})" ;;
    major) TARGET="$best_major"; published="$best_major_pub"
           upmsg="Already running the latest release (${CURRENT})" ;;
    *)     TARGET="$best_major"; published="$best_major_pub"
           upmsg="Already running the latest release (${CURRENT})" ;;
esac

CHECK_AT="$RUN_STARTED"; CHECK_CURRENT="$CURRENT"; CHECK_LATEST="$TARGET"
CHECK_PUBLISHED="$published"; CHECK_REASON=""
RUN_FROM="$CURRENT"; RUN_TARGET="$TARGET"

if [[ -z "$TARGET" ]]; then
    CHECK_OUTCOME="up-to-date"
    finish up-to-date "$upmsg"
fi
# S5: an automatic/unqualified request must not cross a major boundary without
# the host opt-in. An explicit level=major from the panel is the admin's own
# consent and bypasses this gate.
if [[ -z "$LEVEL" && "${TARGET%%.*}" != "${CURRENT%%.*}" && "$ALLOW_MAJOR" != "1" ]]; then
    CHECK_OUTCOME="deferred"; CHECK_REASON="major"
    finish deferred "Release ${TARGET} is a major upgrade; select the major update in the panel or enable CATALYST_UPDATE_ALLOW_MAJOR=1 on the host"
fi
if [[ "$TRIGGER" == "timer" && "$MIN_AGE_HOURS" =~ ^[0-9]+$ && "$MIN_AGE_HOURS" -gt 0 ]]; then
    pub_epoch="$(date -d "$published" +%s 2>/dev/null || echo 0)"
    if (( $(date +%s) - pub_epoch < MIN_AGE_HOURS * 3600 )); then
        CHECK_OUTCOME="deferred"; CHECK_REASON="soak"
        finish deferred "Release ${TARGET} is younger than ${MIN_AGE_HOURS}h; it will be applied on a later run"
    fi
fi
# Host-side backoff for a target that already failed (S7).
if [[ "$TRIGGER" == "timer" && "$RUN_STATUS" == "failed" && "$RUN_TARGET" == "$TARGET" ]]; then
    failed_epoch="$(date -d "$RUN_FINISHED" +%s 2>/dev/null || echo 0)"
    if (( $(date +%s) - failed_epoch < 6 * 3600 )); then
        CHECK_OUTCOME="deferred"; CHECK_REASON="backoff"
        finish deferred "Release ${TARGET} failed recently; the timer will retry after a 6h backoff"
    fi
fi
CHECK_OUTCOME="update-started"
date +%s > "${STATE_DIR}/last-attempt"

avail_kb="$(df -Pk "$STATE_DIR" | awk 'NR==2 {print $4}')"
if [[ "$avail_kb" =~ ^[0-9]+$ ]] && (( avail_kb < 1048576 )); then
    finish failed "Less than 1 GiB free for the pre-update backup" preflight
fi

frame accepted from "$CURRENT" target "$TARGET"
RUN_STATUS="pulling"; save_state
log "Updating ${CURRENT} -> ${TARGET} (trigger ${TRIGGER}${LEVEL:+, level ${LEVEL}}); compose files: ${COMPOSE_FILES[*]}"

# ── Snapshot (D9, S16) ──────────────────────────────────────────────────────
TS="$(date -u +%Y%m%dT%H%M%SZ)"
BACKUP_ROOT="${STATE_DIR}/backups"
RUN_BACKUP="${BACKUP_ROOT}/${TS}"
(umask 077; install -d -m 0700 "$BACKUP_ROOT" "$RUN_BACKUP" "${RUN_BACKUP}/stack")
frame progress message "Backing up the stack and database"
cp -a --no-dereference "${COMPOSE_DIR}/." "${RUN_BACKUP}/stack/" 2>>"$LOG_FILE" ||
    finish failed "Could not snapshot the stack directory" pre-pull
if compose exec -T postgres sh -c 'true' >/dev/null 2>&1; then
    pg_user="$(env_get POSTGRES_USER)"; pg_db="$(env_get POSTGRES_DB)"
    if ! (umask 077; compose exec -T postgres pg_dump -U "${pg_user:-catalyst}" -d "${pg_db:-catalyst_db}" \
            --clean --if-exists > "${RUN_BACKUP}/postgres.sql") 2>>"$LOG_FILE" || [[ ! -s "${RUN_BACKUP}/postgres.sql" ]]; then
        finish failed "The pre-update database backup failed; nothing was changed" pre-pull
    fi
else
    log "Postgres not running; database dump skipped"
fi

restore_snapshot() { # pre-recreate rollback: files and pins only, never the DB (D10)
    log "Restoring stack files from ${RUN_BACKUP}/stack"
    # Clear everything, including files the failed update added, then copy back.
    find "${COMPOSE_DIR:?}" -mindepth 1 -maxdepth 1 -exec rm -rf --one-file-system {} +
    cp -a --no-dereference "${RUN_BACKUP}/stack/." "${COMPOSE_DIR}/" 2>>"$LOG_FILE"
}

step_or_restore() { # step_or_restore <stage> <message> <cmd...>
    local stage="$1" message="$2"; shift 2
    log "${stage}: $*"
    if ! "$@" >>"$LOG_FILE" 2>&1; then
        restore_snapshot || true
        finish failed "$message; the previous files were restored and the panel kept running" "$stage"
    fi
}

# Attestation: "auto" verifies when gh is installed and otherwise relies on the
# release checksums (logged); "1" requires gh; "0" disables it.
if [[ "$VERIFY_ATTESTATION" == "auto" ]]; then
    if command -v "$GH_BIN" >/dev/null 2>&1; then
        VERIFY_ATTESTATION=1
    else
        VERIFY_ATTESTATION=0
        log "WARNING: gh not installed; release verified by checksum only. Install gh for attestation checks."
    fi
elif [[ "$VERIFY_ATTESTATION" == "1" ]] && ! command -v "$GH_BIN" >/dev/null 2>&1; then
    finish failed "Attestation is required (CATALYST_UPDATE_VERIFY_ATTESTATION=1) but gh is not installed on the host" preflight
fi

# ── Apply files, validate, pull (rollback-safe) ─────────────────────────────
frame progress message "Downloading and verifying release ${TARGET}"
step_or_restore pre-pull "Downloading or verifying the release failed" \
    env CATALYST_VERIFY_ATTESTATION="$VERIFY_ATTESTATION" \
    bash "$UPDATE_SCRIPT" --version "v${TARGET}" --compose-dir "$COMPOSE_DIR" --no-backup --no-db-dump
step_or_restore pre-pull "The new compose configuration is invalid" compose config -q
frame pulling message "Pulling Catalyst images"
step_or_restore pull "Pulling the new images failed" compose pull

# ── Recreate + verify (no automatic restore past this point) ────────────────
RUN_STATUS="restarting"; save_state
frame restarting message "Recreating the Catalyst containers"
if ! compose up -d >>"$LOG_FILE" 2>&1; then
    finish failed "Recreating the containers failed. Restore with: bash ${COMPOSE_DIR}/update.sh --restore ${RUN_BACKUP}/stack" compose-up
fi

health_body() {
    if [[ -n "$HEALTH_URL" ]]; then
        curl -fsS --max-time 5 -H 'Accept: application/json' "$HEALTH_URL" 2>/dev/null
    else
        compose exec -T backend node -e \
            'fetch("http://127.0.0.1:3000/health").then(r=>r.text()).then(t=>process.stdout.write(t)).catch(()=>process.exit(1))' 2>/dev/null
    fi
}
deadline=$(( $(date +%s) + HEALTH_TIMEOUT ))
healthy=false
while (( $(date +%s) < deadline )); do
    body="$(health_body || true)"
    if [[ "$body" =~ \"status\":\"ok\" && "$body" =~ \"version\":\"v?([0-9]+\.[0-9]+\.[0-9]+) ]] &&
       [[ "${BASH_REMATCH[1]}" == "$TARGET" ]]; then
        healthy=true; break
    fi
    sleep 3
done
if ! $healthy; then
    finish failed "The panel did not report healthy on ${TARGET}. Database backup: ${RUN_BACKUP}/postgres.sql" health
fi

# ── Refresh host service files from the verified tree (S3) ──────────────────
if [[ -f "${COMPOSE_DIR}/host-update/install.sh" ]]; then
    bash "${COMPOSE_DIR}/host-update/install.sh" --refresh >>"$LOG_FILE" 2>&1 ||
        log "WARNING: host service refresh failed; keeping the previous service files"
fi

# Retention.
mapfile -t old < <(find "$BACKUP_ROOT" -mindepth 1 -maxdepth 1 -type d -printf '%f\n' | sort)
if (( ${#old[@]} > BACKUP_KEEP )); then
    for ((i = 0; i < ${#old[@]} - BACKUP_KEEP; i++)); do rm -rf "${BACKUP_ROOT:?}/${old[$i]}"; done
fi

finish completed "Update complete; now running ${TARGET}"
