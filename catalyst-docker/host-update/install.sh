#!/usr/bin/env bash
# =============================================================================
# Catalyst — install the host update service (no Docker socket in the backend)
#
# Modes:
#   both    panel "Trigger Update" (request socket) + automatic host timer
#   socket  panel "Trigger Update" only
#   timer   automatic host timer only (strictest: nothing mounted in the backend)
#   off     installed but disabled
#
# Usage:
#   sudo bash install.sh --mode both [--compose-dir /opt/catalyst-docker]
#   sudo bash install.sh --mode both --schedule daily --schedule-time 04:00 --random-delay 1h
#   sudo bash install.sh --compose-files docker-compose.yml:docker-compose.caddy.yml
#   sudo bash install.sh --refresh              # reinstall script/units, keep config
#   sudo bash install.sh --uninstall [--purge]  # --purge also removes state/backups
#
# Disable automatic updates at any time (kill switch):
#   sudo systemctl disable --now catalyst-update.timer
# =============================================================================
set -euo pipefail

COMPOSE_DIR=""
COMPOSE_FILES=""
SOCKET_GROUP="catalyst-update"
MODE=""
SCHEDULE="daily"
SCHEDULE_TIME="04:00"
RANDOM_DELAY="1h"
ACTION="install"
PURGE=false
INSTALL_DIR="/usr/local/lib/catalyst-update"
UNIT_DIR="/etc/systemd/system"
CONFIG_DIR="/etc/catalyst-update"
CONFIG_FILE="${CONFIG_DIR}/config"
STATE_DIR="/var/lib/catalyst-update"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

while [[ $# -gt 0 ]]; do
    case "$1" in
        --mode) MODE="${2:?--mode needs off|timer|socket|both}"; shift 2 ;;
        --compose-dir) COMPOSE_DIR="${2:?--compose-dir needs a directory}"; shift 2 ;;
        --compose-files) COMPOSE_FILES="${2:?--compose-files needs a colon-separated list}"; shift 2 ;;
        --socket-group) SOCKET_GROUP="${2:?--socket-group needs a group}"; shift 2 ;;
        --schedule) SCHEDULE="${2:?--schedule needs daily|weekly}"; shift 2 ;;
        --schedule-time) SCHEDULE_TIME="${2:?--schedule-time needs HH:MM}"; shift 2 ;;
        --random-delay) RANDOM_DELAY="${2:?--random-delay needs a duration}"; shift 2 ;;
        --refresh) ACTION="refresh"; shift ;;
        --uninstall) ACTION="uninstall"; shift ;;
        --purge) PURGE=true; shift ;;
        -h|--help) sed -n '2,20p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
        *) echo "Unknown option: $1" >&2; exit 1 ;;
    esac
done

die() { echo "host-update: $*" >&2; exit 1; }
[[ "$(id -u)" -eq 0 ]] || die "run this as root (sudo bash install.sh)"
command -v systemctl >/dev/null 2>&1 || die "systemd is required"

# ── Uninstall ───────────────────────────────────────────────────────────────
if [[ "$ACTION" == "uninstall" ]]; then
    systemctl disable --now catalyst-update.timer catalyst-update.socket 2>/dev/null || true
    rm -rf "${UNIT_DIR}/catalyst-update.socket" "${UNIT_DIR}/catalyst-update@.service" \
        "${UNIT_DIR}/catalyst-update.timer" "${UNIT_DIR}/catalyst-update-apply.service" \
        "${UNIT_DIR}"/catalyst-update*.d "$INSTALL_DIR" "$CONFIG_DIR" \
        /etc/tmpfiles.d/catalyst-update.conf
    $PURGE && rm -rf "$STATE_DIR" /run/catalyst-update-state
    systemctl daemon-reload
    echo "Host update service removed.${PURGE:+ }$($PURGE && echo 'State and backups purged.' || echo "State kept in ${STATE_DIR}.")"
    exit 0
fi

# Refresh may only install files that root alone could have written (S2/S3).
assert_root_owned() {
    local path="$1" owner mode
    while :; do
        owner="$(stat -c '%u' "$path")"; mode="$(stat -c '%a' "$path")"
        [[ "$owner" == "0" ]] || die "${path} must be owned by root"
        (( (8#$mode & 8#022) == 0 )) || die "${path} must not be group/world-writable"
        [[ "$path" == "/" ]] && break
        path="$(dirname "$path")"
    done
}
for f in catalyst-update-service.sh catalyst-update.socket catalyst-update@.service \
         catalyst-update.timer catalyst-update-apply.service; do
    [[ -f "${HERE}/${f}" ]] || die "missing ${f} next to install.sh"
    assert_root_owned "${HERE}/${f}"
done

install_files() {
    local f tmp
    install -d -m 0755 "$INSTALL_DIR"
    # The units mount /var/lib/catalyst-update read-write under
    # ProtectSystem=strict; systemd refuses to spawn them (226/NAMESPACE) when
    # a ReadWritePaths entry does not exist yet.
    install -d -m 0700 "$STATE_DIR"
    tmp="$(mktemp "${INSTALL_DIR}/.svc.XXXXXX")"
    install -m 0755 "${HERE}/catalyst-update-service.sh" "$tmp"
    mv -f "$tmp" "${INSTALL_DIR}/catalyst-update-service.sh"   # atomic; safe mid-run
    for f in catalyst-update.socket catalyst-update@.service catalyst-update.timer catalyst-update-apply.service; do
        tmp="$(mktemp "${UNIT_DIR}/.${f}.XXXXXX")"
        install -m 0644 "${HERE}/${f}" "$tmp"
        mv -f "$tmp" "${UNIT_DIR}/${f}"
    done
    printf 'd /run/catalyst-update-state 0755 root root -\nd /var/lib/catalyst-update 0700 root root -\n' > /etc/tmpfiles.d/catalyst-update.conf
    systemd-tmpfiles --create /etc/tmpfiles.d/catalyst-update.conf 2>/dev/null || {
        install -d -m 0755 /run/catalyst-update-state
        install -d -m 0700 "$STATE_DIR"
    }
}

if [[ "$ACTION" == "refresh" ]]; then
    [[ -f "$CONFIG_FILE" ]] || die "not installed (no ${CONFIG_FILE}); run without --refresh first"
    install_files
    systemctl daemon-reload
    echo "Host update service files refreshed; configuration kept."
    exit 0
fi

# ── Install / reconfigure ───────────────────────────────────────────────────
config_get() { [[ -f "$CONFIG_FILE" ]] && sed -n "s/^$1=//p" "$CONFIG_FILE" | head -n1 | tr -d '"'; }
[[ -n "$COMPOSE_DIR" ]] || COMPOSE_DIR="$(config_get CATALYST_COMPOSE_DIR || true)"
[[ -n "$COMPOSE_DIR" ]] || COMPOSE_DIR="/opt/catalyst-docker"
[[ -n "$MODE" ]] || MODE="$(config_get CATALYST_UPDATE_MODE || true)"
[[ -n "$MODE" ]] || MODE="both"
case "$MODE" in off|timer|socket|both) ;; *) die "--mode must be off, timer, socket or both" ;; esac
case "$SCHEDULE" in daily|weekly) ;; *) die "--schedule must be daily or weekly" ;; esac
[[ "$SCHEDULE_TIME" =~ ^([01][0-9]|2[0-3]):[0-5][0-9]$ ]] || die "--schedule-time must be HH:MM"
[[ "$RANDOM_DELAY" =~ ^[0-9]+(s|min|m|h)?$ ]] || die "--random-delay must look like 30min or 1h"

for value in "$COMPOSE_DIR" "$COMPOSE_FILES"; do
    [[ "$value" != *$'\n'* && "$value" != *$'\r'* && "$value" != *'"'* && "$value" != *'$'* && "$value" != *'`'* ]] ||
        die "refusing a compose path containing newline, quote, \$ or backtick"
done
COMPOSE_DIR="$(cd "$COMPOSE_DIR" 2>/dev/null && pwd)" || die "compose dir not found"
[[ "$COMPOSE_DIR" != "/" && "$COMPOSE_DIR" != "/root" ]] || die "refusing compose dir ${COMPOSE_DIR}"
[[ -f "${COMPOSE_DIR}/docker-compose.yml" ]] || die "no docker-compose.yml in ${COMPOSE_DIR}; pass --compose-dir"
assert_root_owned "${COMPOSE_DIR}/docker-compose.yml"
[[ -f "${COMPOSE_DIR}/update.sh" ]] && assert_root_owned "${COMPOSE_DIR}/update.sh"

ENV_FILE="${COMPOSE_DIR}/.env"
[[ -f "$ENV_FILE" ]] || { (umask 077; : > "$ENV_FILE"); }
env_get() { sed -n "s/^[[:space:]]*$1=//p" "$ENV_FILE" | head -n1 | tr -d '"'"'"; }
env_set() { # atomic, preserves mode
    local key="$1" val="$2" tmp
    tmp="$(mktemp "${COMPOSE_DIR}/.env.XXXXXX")"
    grep -v "^[[:space:]]*${key}=" "$ENV_FILE" > "$tmp" || true
    printf '%s=%s\n' "$key" "$val" >> "$tmp"
    chmod --reference="$ENV_FILE" "$tmp"; chown --reference="$ENV_FILE" "$tmp"
    mv -f "$tmp" "$ENV_FILE"
}

# Ordered compose file list: flag > existing config > COMPOSE_FILE (.env) >
# AUTO_UPDATE_DOCKER_COMPOSE_PATH (.env, comma list) > base file.
uses_socket() { [[ "$MODE" == "socket" || "$MODE" == "both" ]]; }
[[ -n "$COMPOSE_FILES" ]] || COMPOSE_FILES="$(config_get CATALYST_COMPOSE_FILES || true)"
[[ -n "$COMPOSE_FILES" ]] || COMPOSE_FILES="$(env_get COMPOSE_FILE)"
if [[ -z "$COMPOSE_FILES" ]]; then
    legacy="$(env_get AUTO_UPDATE_DOCKER_COMPOSE_PATH)"
    COMPOSE_FILES="${legacy//,/:}"
fi
[[ -n "$COMPOSE_FILES" ]] || COMPOSE_FILES="docker-compose.yml"
abs=()
IFS=':' read -r -a rel <<< "$COMPOSE_FILES"
for f in "${rel[@]}"; do
    [[ -z "$f" ]] && continue
    [[ "$f" == /* ]] || f="${COMPOSE_DIR}/${f}"
    # Never keep the legacy Docker-socket overlay (D12).
    [[ "$(basename "$f")" == "docker-compose.auto-update.yml" ]] && { echo "Dropping legacy docker-compose.auto-update.yml from the file list"; continue; }
    [[ "$(basename "$f")" == "docker-compose.host-update.yml" ]] && continue
    [[ -f "$f" ]] || die "compose file not found: $f"
    assert_root_owned "$f"
    abs+=("$f")
done
if uses_socket; then
    [[ -f "${COMPOSE_DIR}/docker-compose.host-update.yml" ]] || die "docker-compose.host-update.yml missing in ${COMPOSE_DIR}"
    abs+=("${COMPOSE_DIR}/docker-compose.host-update.yml")
fi
COMPOSE_FILES_ABS="$(IFS=':'; printf '%s' "${abs[*]}")"

# Socket group (S1): never gid 0 or the docker group.
SOCKET_GID=""
if uses_socket; then
    [[ "$SOCKET_GROUP" =~ ^[a-z_][a-z0-9_-]*$ ]] || die "invalid --socket-group"
    [[ "$SOCKET_GROUP" != "docker" && "$SOCKET_GROUP" != "root" ]] || die "the socket group must not be docker or root"
    getent group "$SOCKET_GROUP" >/dev/null 2>&1 || groupadd --system "$SOCKET_GROUP"
    SOCKET_GID="$(getent group "$SOCKET_GROUP" | cut -d: -f3)"
    DOCKER_GID="$(getent group docker | cut -d: -f3 || true)"
    [[ -n "$SOCKET_GID" && "$SOCKET_GID" != "0" ]] || die "socket group must not be gid 0"
    [[ -z "$DOCKER_GID" || "$SOCKET_GID" != "$DOCKER_GID" ]] || die "socket group must not share the docker gid"
fi

# ── Config (root-owned 0600; the service only sources it when root-owned) ──
install -d -m 0755 "$CONFIG_DIR"
tmp="$(mktemp "${CONFIG_DIR}/.config.XXXXXX")"
existing() { config_get "$1" || true; }
cat > "$tmp" <<EOF
# Generated by catalyst-docker/host-update/install.sh. Values must not contain quotes.
CATALYST_UPDATE_MODE=${MODE}
CATALYST_COMPOSE_DIR=${COMPOSE_DIR}
CATALYST_COMPOSE_FILES=${COMPOSE_FILES_ABS}
CATALYST_UPDATE_STATE_DIR=${STATE_DIR}
CATALYST_UPDATE_BACKUP_KEEP=$(v="$(existing CATALYST_UPDATE_BACKUP_KEEP)"; echo "${v:-5}")
CATALYST_UPDATE_MIN_AGE_HOURS=$(v="$(existing CATALYST_UPDATE_MIN_AGE_HOURS)"; echo "${v:-24}")
CATALYST_UPDATE_ALLOW_MAJOR=$(v="$(existing CATALYST_UPDATE_ALLOW_MAJOR)"; echo "${v:-0}")
CATALYST_UPDATE_VERIFY_ATTESTATION=$(v="$(existing CATALYST_UPDATE_VERIFY_ATTESTATION)"; echo "${v:-auto}")
CATALYST_UPDATE_HEALTH_TIMEOUT_SECONDS=$(v="$(existing CATALYST_UPDATE_HEALTH_TIMEOUT_SECONDS)"; echo "${v:-180}")
CATALYST_UPDATE_COOLDOWN_SECONDS=$(v="$(existing CATALYST_UPDATE_COOLDOWN_SECONDS)"; echo "${v:-600}")
EOF
chmod 0600 "$tmp"; mv -f "$tmp" "$CONFIG_FILE"

install_files

# Unit drop-ins: only the compose tree is writable (no parent dir, review D9).
systemd_escape() { local v="$1"; v="${v//\\/\\\\}"; v="${v//\"/\\\"}"; v="${v//%/%%}"; printf '%s' "$v"; }
for unit in "catalyst-update@.service" "catalyst-update-apply.service"; do
    install -d -m 0755 "${UNIT_DIR}/${unit}.d"
    tmp="$(mktemp "${UNIT_DIR}/${unit}.d/.10.XXXXXX")"
    printf '# Generated by host-update/install.sh\n[Service]\nReadWritePaths="%s"\n' "$(systemd_escape "$COMPOSE_DIR")" > "$tmp"
    chmod 0644 "$tmp"; mv -f "$tmp" "${UNIT_DIR}/${unit}.d/10-compose.conf"
    rm -f "${UNIT_DIR}/${unit}.d/10-compose.conf.legacy"
done
if uses_socket; then
    install -d -m 0755 "${UNIT_DIR}/catalyst-update.socket.d"
    tmp="$(mktemp "${UNIT_DIR}/catalyst-update.socket.d/.10.XXXXXX")"
    printf '# Generated by host-update/install.sh\n[Socket]\nSocketMode=0660\nSocketGroup=%s\n' "$SOCKET_GROUP" > "$tmp"
    chmod 0644 "$tmp"; mv -f "$tmp" "${UNIT_DIR}/catalyst-update.socket.d/10-group.conf"
fi
if [[ "$SCHEDULE" == "weekly" ]]; then calendar="Sun *-*-* ${SCHEDULE_TIME}:00"; else calendar="*-*-* ${SCHEDULE_TIME}:00"; fi
install -d -m 0755 "${UNIT_DIR}/catalyst-update.timer.d"
tmp="$(mktemp "${UNIT_DIR}/catalyst-update.timer.d/.10.XXXXXX")"
printf '# Generated by host-update/install.sh\n[Timer]\nOnCalendar=\nOnCalendar=%s\nRandomizedDelaySec=%s\n' "$calendar" "$RANDOM_DELAY" > "$tmp"
chmod 0644 "$tmp"; mv -f "$tmp" "${UNIT_DIR}/catalyst-update.timer.d/10-schedule.conf"

# Tell the panel which mode it is in (read-only capability reporting).
case "$MODE" in both) panel_mode="host-both" ;; socket) panel_mode="host-socket" ;; timer) panel_mode="host-timer" ;; *) panel_mode="off" ;; esac
env_set CATALYST_UPDATE_MODE "$panel_mode"
if uses_socket; then
    env_set CATALYST_UPDATE_SOCKET_GROUP_ID "$SOCKET_GID"
    # Make plain `docker compose up -d` keep the overlay (paths relative to the dir).
    rel_list=""
    for f in "${abs[@]}"; do rel_list+="${rel_list:+:}${f#"${COMPOSE_DIR}/"}"; done
    env_set COMPOSE_FILE "$rel_list"
fi
legacy_list="$(env_get AUTO_UPDATE_DOCKER_COMPOSE_PATH)"
if [[ "$legacy_list" == *docker-compose.auto-update.yml* ]]; then
    env_set AUTO_UPDATE_DOCKER_COMPOSE_PATH "${legacy_list//,*docker-compose.auto-update.yml/}"
fi

systemctl daemon-reload
# A previous socket that died (e.g. trigger-limit-hit) stays failed until
# reset; reset failed state before enabling so an upgrade recovers it.
systemctl reset-failed catalyst-update.socket catalyst-update.timer catalyst-update-apply.service 2>/dev/null || true
case "$MODE" in
    both)   systemctl enable --now catalyst-update.socket catalyst-update.timer ;;
    socket) systemctl enable --now catalyst-update.socket; systemctl disable --now catalyst-update.timer 2>/dev/null || true ;;
    timer)  systemctl enable --now catalyst-update.timer; systemctl disable --now catalyst-update.socket 2>/dev/null || true ;;
    off)    systemctl disable --now catalyst-update.socket catalyst-update.timer 2>/dev/null || true ;;
esac

if uses_socket; then
    sock_gid="$(stat -c '%g' /run/catalyst-update/update.sock 2>/dev/null || true)"
    if [[ -n "$sock_gid" && "$sock_gid" != "$SOCKET_GID" ]]; then
        echo "WARNING: /run/catalyst-update/update.sock is gid ${sock_gid}, expected ${SOCKET_GID}" >&2
    fi
fi

cat <<EOF

Host update service installed (mode: ${MODE}).
  compose dir:   ${COMPOSE_DIR}
  compose files: ${COMPOSE_FILES_ABS}
  schedule:      ${calendar} (+ up to ${RANDOM_DELAY} random delay; 24h release soak)
  config:        ${CONFIG_FILE}
  logs:          journalctl -u 'catalyst-update*'  |  ${STATE_DIR}/update.log

Apply the new compose activation (recreates the backend without the Docker socket):
  cd ${COMPOSE_DIR} && docker compose up -d

Kill switch for automatic updates:  sudo systemctl disable --now catalyst-update.timer
EOF
