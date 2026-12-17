#!/usr/bin/env bash
# =============================================================================
# Catalyst — install the host update service (no Docker socket in the backend)
#
# What this gives you (issue #437):
#   The panel's Update button keeps working, but the backend is never given
#   /var/run/docker.sock. It can only ask a systemd service for one operation,
#   "update this installation", and read its progress. The service runs the
#   operator-owned update.sh + compose commands as root on the host.
#
# What this does:
#   1. Installs catalyst-update-service.sh to /usr/local/lib/catalyst-update/
#   2. Installs the systemd .socket/.service units and enables the socket
#   3. Writes a drop-in with the compose directory and ordered compose file
#      list (base + TLS/update overlays), escaped safely (no sed templating)
#   4. Prints the compose overlay snippet that mounts the socket into the
#      backend (docker-compose.host-update.yml, shipped next to this file)
#
# Usage:
#   sudo bash install.sh                 # /opt/catalyst-docker
#   sudo bash install.sh --compose-dir /srv/catalyst-docker
#   sudo bash install.sh --socket-group docker   # who may connect
#   sudo bash install.sh --compose-files docker-compose.yml:docker-compose.caddy.yml
# =============================================================================
set -euo pipefail

COMPOSE_DIR="/opt/catalyst-docker"
COMPOSE_FILES=""
SOCKET_GROUP="catalyst-update"
INSTALL_DIR="/usr/local/lib/catalyst-update"
UNIT_DIR="/etc/systemd/system"
DROPIN_DIR="${UNIT_DIR}/catalyst-update@.service.d"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

while [[ $# -gt 0 ]]; do
    case "$1" in
        --compose-dir) COMPOSE_DIR="${2:?--compose-dir needs a directory}"; shift 2 ;;
        --compose-files) COMPOSE_FILES="${2:?--compose-files needs a colon-separated list}"; shift 2 ;;
        --socket-group) SOCKET_GROUP="${2:?--socket-group needs a group}"; shift 2 ;;
        -h|--help)
            sed -n '2,29p' "$0" | sed 's/^# \{0,1\}//'
            exit 0
            ;;
        *) echo "Unknown option: $1" >&2; exit 1 ;;
    esac
done

if [[ "$(id -u)" -ne 0 ]]; then
    echo "Run this as root (sudo bash install.sh)." >&2
    exit 1
fi
if [[ ! -f "${COMPOSE_DIR}/docker-compose.yml" ]]; then
    echo "No docker-compose.yml in ${COMPOSE_DIR}. Pass --compose-dir." >&2
    exit 1
fi
for value in "$COMPOSE_DIR" "$COMPOSE_FILES"; do
    if [[ "$value" == *$'\n'* || "$value" == *$'\r'* || "$value" == *$'\0'* ]]; then
        echo "Refusing a compose path containing newline/NUL characters" >&2
        exit 1
    fi
done
if ! command -v systemctl >/dev/null 2>&1; then
    echo "systemd is required; this service is socket-activated." >&2
    exit 1
fi

getent group "$SOCKET_GROUP" >/dev/null 2>&1 || groupadd --system "$SOCKET_GROUP"

# Security review S1: the backend joins this group via group_add. Never let it
# be root (gid 0) or the docker group (root-equivalent through the daemon).
SOCKET_GID="$(getent group "$SOCKET_GROUP" | cut -d: -f3)"
if [[ -z "$SOCKET_GID" || "$SOCKET_GID" == "0" ]]; then
    echo "Refusing socket group '${SOCKET_GROUP}' (gid ${SOCKET_GID:-unknown}): must not be gid 0." >&2
    exit 1
fi
DOCKER_GID="$(getent group docker | cut -d: -f3 || true)"
if [[ -n "$DOCKER_GID" && "$SOCKET_GID" == "$DOCKER_GID" ]] || [[ "$SOCKET_GROUP" == "docker" ]]; then
    echo "Refusing the docker group as the socket group: it is root-equivalent." >&2
    exit 1
fi

# Persist the GID for docker-compose.host-update.yml (it refuses to start
# without it rather than falling back to gid 0).
ENV_FILE="${COMPOSE_DIR}/.env"
touch "$ENV_FILE"
if grep -q '^CATALYST_UPDATE_SOCKET_GROUP_ID=' "$ENV_FILE"; then
    tmp_env="$(mktemp "${COMPOSE_DIR}/.env.XXXXXX")"
    sed "s/^CATALYST_UPDATE_SOCKET_GROUP_ID=.*/CATALYST_UPDATE_SOCKET_GROUP_ID=${SOCKET_GID}/" "$ENV_FILE" > "$tmp_env"
    chmod --reference="$ENV_FILE" "$tmp_env"
    mv -f "$tmp_env" "$ENV_FILE"
else
    printf 'CATALYST_UPDATE_SOCKET_GROUP_ID=%s\n' "$SOCKET_GID" >> "$ENV_FILE"
fi

install -d -m 0755 "$INSTALL_DIR"
install -m 0755 "${HERE}/catalyst-update-service.sh" "${INSTALL_DIR}/catalyst-update-service.sh"
install -m 0644 "${HERE}/catalyst-update@.service" "${UNIT_DIR}/catalyst-update@.service"
install -m 0644 "${HERE}/catalyst-update.socket" "${UNIT_DIR}/catalyst-update.socket"

# Escape a value for a systemd unit Environment=/ReadWritePaths= assignment:
# backslash and double quote are escaped, and '%' is doubled so systemd does
# not treat it as a specifier (audit A6/D4: no raw sed interpolation).
systemd_escape() {
    local v="$1"
    v="${v//\\/\\\\}"
    v="${v//\"/\\\"}"
    v="${v//%/%%}"
    printf '%s' "$v"
}

# Resolve the ordered compose file list (absolute paths, colon-separated).
if [[ -z "$COMPOSE_FILES" ]]; then
    if [[ -n "${COMPOSE_FILE:-}" ]]; then
        COMPOSE_FILES="$COMPOSE_FILE"
    else
        COMPOSE_FILES="docker-compose.yml"
        # .env may list overlays for the panel's own updater; honour it.
        if [[ -f "${COMPOSE_DIR}/.env" ]]; then
            env_files="$(sed -n 's/^[[:space:]]*AUTO_UPDATE_DOCKER_COMPOSE_PATH=//p' "${COMPOSE_DIR}/.env" | head -n1)"
            if [[ -n "$env_files" ]]; then
                COMPOSE_FILES="${env_files//,/:}"
            fi
        fi
    fi
fi
abs_files=()
IFS=':' read -r -a rel_files <<< "$COMPOSE_FILES"
for f in "${rel_files[@]}"; do
    [[ -z "$f" ]] && continue
    if [[ "$f" != /* ]]; then
        f="${COMPOSE_DIR}/${f}"
    fi
    if [[ ! -f "$f" ]]; then
        echo "Compose file not found: $f" >&2
        exit 1
    fi
    abs_files+=("$f")
done
if [[ "${#abs_files[@]}" -eq 0 ]]; then
    echo "No compose files selected" >&2
    exit 1
fi
COMPOSE_FILES_ABS="$(IFS=':'; printf '%s' "${abs_files[*]}")"

# Drop-in carries the operator-specific path settings. It is replaced
# atomically; no sed over the unit file.
install -d -m 0755 "$DROPIN_DIR"
DROPIN="$(mktemp "${DROPIN_DIR}/.10-compose.XXXXXX")"
escaped_dir="$(systemd_escape "$COMPOSE_DIR")"
escaped_files="$(systemd_escape "$COMPOSE_FILES_ABS")"
compose_parent="$(dirname "$COMPOSE_DIR")"
escaped_parent="$(systemd_escape "$compose_parent")"
cat > "$DROPIN" <<EOF
# Generated by catalyst-docker/host-update/install.sh — do not edit by hand.
[Service]
Environment="CATALYST_COMPOSE_DIR=${escaped_dir}"
Environment="CATALYST_COMPOSE_FILES=${escaped_files}"
ReadWritePaths=${escaped_dir} ${escaped_parent} /var/lib/catalyst-update /tmp
EOF
chmod 0644 "$DROPIN"
mv -f "$DROPIN" "${DROPIN_DIR}/10-compose.conf"

# Only members of the socket group may ask for an update.
install -d -m 0755 "${UNIT_DIR}/catalyst-update.socket.d"
SOCKET_DROPIN="$(mktemp "${UNIT_DIR}/catalyst-update.socket.d/.10-group.XXXXXX")"
cat > "$SOCKET_DROPIN" <<EOF
# Generated by catalyst-docker/host-update/install.sh — do not edit by hand.
[Socket]
SocketMode=0660
SocketGroup=${SOCKET_GROUP}
EOF
chmod 0644 "$SOCKET_DROPIN"
mv -f "$SOCKET_DROPIN" "${UNIT_DIR}/catalyst-update.socket.d/10-group.conf"

systemctl daemon-reload
systemctl enable --now catalyst-update.socket

cat <<EOF

Host update service installed.

  socket:        /run/catalyst-update/update.sock (group ${SOCKET_GROUP})
  compose dir:   ${COMPOSE_DIR}
  compose files: ${COMPOSE_FILES_ABS}
  service logs:  journalctl -u 'catalyst-update@*'

Enable it in the panel by starting the stack with the host-update overlay:

  cd ${COMPOSE_DIR}
  docker compose -f docker-compose.yml -f docker-compose.host-update.yml up -d

The overlay mounts ONLY the update socket into the backend — no Docker socket.

The backend user must be able to open the socket: add its uid to the
"${SOCKET_GROUP}" group, or set CATALYST_UPDATE_SOCKET_GROUP_ID when starting
the stack (docker-compose.host-update.yml reads it to set the group owner).

Do NOT also start docker-compose.auto-update.yml: that one mounts the Docker
socket and defeats the separation this service provides.
EOF
