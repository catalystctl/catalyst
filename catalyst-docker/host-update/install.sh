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
#   3. Prints the compose overlay snippet that mounts the socket into the
#      backend (docker-compose.host-update.yml, shipped next to this file)
#
# Usage:
#   sudo bash install.sh                 # /opt/catalyst-docker
#   sudo bash install.sh --compose-dir /srv/catalyst-docker
#   sudo bash install.sh --socket-group docker   # who may connect
# =============================================================================
set -euo pipefail

COMPOSE_DIR="/opt/catalyst-docker"
SOCKET_GROUP="catalyst-update"
INSTALL_DIR="/usr/local/lib/catalyst-update"
UNIT_DIR="/etc/systemd/system"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

while [[ $# -gt 0 ]]; do
    case "$1" in
        --compose-dir) COMPOSE_DIR="${2:?--compose-dir needs a directory}"; shift 2 ;;
        --socket-group) SOCKET_GROUP="${2:?--socket-group needs a group}"; shift 2 ;;
        -h|--help)
            sed -n '2,24p' "$0" | sed 's/^# \{0,1\}//'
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
if ! command -v systemctl >/dev/null 2>&1; then
    echo "systemd is required; this service is socket-activated." >&2
    exit 1
fi

getent group "$SOCKET_GROUP" >/dev/null 2>&1 || groupadd --system "$SOCKET_GROUP"

install -d -m 0755 "$INSTALL_DIR"
install -m 0755 "${HERE}/catalyst-update-service.sh" "${INSTALL_DIR}/catalyst-update-service.sh"

# The unit's Environment= carries the operator's compose directory.
sed "s|^Environment=CATALYST_COMPOSE_DIR=.*|Environment=CATALYST_COMPOSE_DIR=${COMPOSE_DIR}|" \
    "${HERE}/catalyst-update@.service" > "${UNIT_DIR}/catalyst-update@.service"
install -m 0644 "${HERE}/catalyst-update.socket" "${UNIT_DIR}/catalyst-update.socket"

# Only members of the socket group may ask for an update.
sed -i "s|^SocketMode=.*|SocketMode=0660\nSocketGroup=${SOCKET_GROUP}|" "${UNIT_DIR}/catalyst-update.socket"

systemctl daemon-reload
systemctl enable --now catalyst-update.socket

cat <<EOF

Host update service installed.

  socket:        /run/catalyst-update/update.sock (group ${SOCKET_GROUP})
  compose dir:   ${COMPOSE_DIR}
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
