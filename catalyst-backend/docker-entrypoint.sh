#!/bin/sh
# Catalyst Backend - Docker Entrypoint
# Auto-runs database migrations on startup

set -e

echo "==> Catalyst Backend starting..."

# Join the docker.sock group so the panel Update button can talk to the host
# daemon after we drop root.
#
# SECURITY (audit S1-7): the socket is not mounted by default, so this whole
# block is normally a no-op. It only runs when the operator opted in via
# docker-compose.auto-update.yml (or an equivalent mount). The predecessor here
# widened traversal with `chmod o+x` on every ancestor of the compose dir; the
# walk now refuses to start from / or /root so a bad compose path cannot open
# the filesystem root.
if [ "$(id -u)" = "0" ] && [ -S "${DOCKER_SOCKET_PATH:-/var/run/docker.sock}" ]; then
    sock_gid="$(stat -c '%g' "${DOCKER_SOCKET_PATH:-/var/run/docker.sock}" 2>/dev/null || true)"
    if [ -n "$sock_gid" ]; then
        if ! getent group "$sock_gid" >/dev/null 2>&1; then
            addgroup -g "$sock_gid" docker >/dev/null
        fi
        sock_group="$(getent group "$sock_gid" | cut -d: -f1)"
        addgroup catalyst "$sock_group" >/dev/null 2>&1 || true
    fi
    # Image /root is 0700. A same-path bind of /root/catalyst-docker is
    # unreachable unless parents are traversable by user catalyst. Walk from the
    # container user's data roots only, so we do not open / or /root.
    compose_path="${AUTO_UPDATE_DOCKER_COMPOSE_PATH:-}"
    # The setting may hold an ordered list (base + overlays); the first file's
    # directory is the project working directory that needs traversal.
    compose_path="${compose_path%%,*}"
    if [ -n "$compose_path" ]; then
        dir=$(dirname "$compose_path")
        case "$dir" in
            /|/root|/root/*) ;;
            *)
                while [ "$dir" != "/" ] && [ "$dir" != "." ]; do
                    # Only traverse; never grant read or list on the contents.
                    chmod o+x "$dir" 2>/dev/null || true
                    dir=$(dirname "$dir")
                done
                ;;
        esac
    fi
else
    echo "==> Container engine socket not mounted; in-panel self-update is disabled (default)."
fi

# Host update service socket (#437): lets the Update button work without the
# Docker socket. Same privilege-drop path as above — join the socket's group so
# the panel can ask the service for one update operation.
update_sock="${CATALYST_UPDATE_SERVICE_SOCKET:-/run/catalyst-update/update.sock}"
if [ "$(id -u)" = "0" ] && [ -S "$update_sock" ]; then
    update_gid="$(stat -c '%g' "$update_sock" 2>/dev/null || true)"
    # Never join the root group through the update socket (review S1/S13).
    if [ "$update_gid" = "0" ]; then
        echo "==> WARNING: update socket is owned by gid 0; not joining it (re-run host-update/install.sh)."
        update_gid=""
    fi
    if [ -n "$update_gid" ]; then
        if ! getent group "$update_gid" >/dev/null 2>&1; then
            addgroup -g "$update_gid" catalyst-update >/dev/null
        fi
        update_group="$(getent group "$update_gid" | cut -d: -f1)"
        addgroup catalyst "$update_group" >/dev/null 2>&1 || true
    fi
fi

# Ensure data directories exist (volumes may be mounted over the Dockerfile-created dirs).
# The roots are overridable so the entrypoint can be exercised outside a container.
DATA_ROOT="${CATALYST_DATA_ROOT:-/var/lib/catalyst}"
BACKUP_STREAM_DIR="${CATALYST_BACKUP_STREAM_DIR:-/tmp/catalyst-backup-stream}"
BACKUP_TRANSFER_DIR="${CATALYST_BACKUP_TRANSFER_DIR:-/tmp/catalyst-backup-transfer}"
mkdir -p "${DATA_ROOT}/servers" \
         "${DATA_ROOT}/backups" \
         "${DATA_ROOT}/plugins" \
         "${DATA_ROOT}/panel" \
         "$BACKUP_STREAM_DIR" \
         "$BACKUP_TRANSFER_DIR"
# Chown only directories that are not already owned by catalyst. The old
# `chown -R` over the whole tree ran on every start over server files and
# backups — O(files), and minutes on large nodes (audit C9). The recursive
# chown now runs only when a root directory's owner differs (first boot with a
# fresh root-owned volume, or after a restore as root).
if [ "$(id -u)" = "0" ] && id catalyst >/dev/null 2>&1; then
    catalyst_uid="$(id -u catalyst)"
    catalyst_gid="$(id -g catalyst)"
    for dir in "${DATA_ROOT}" \
               "${DATA_ROOT}/servers" \
               "${DATA_ROOT}/backups" \
               "${DATA_ROOT}/plugins" \
               "${DATA_ROOT}/panel" \
               "$BACKUP_STREAM_DIR" \
               "$BACKUP_TRANSFER_DIR"; do
        [ -d "$dir" ] || continue
        if [ "$(stat -c '%u:%g' "$dir" 2>/dev/null)" != "${catalyst_uid}:${catalyst_gid}" ]; then
            chown -R catalyst:catalyst "$dir" 2>/dev/null || true
        fi
    done
fi
# Run pending migrations (non-destructive — safe to run on every start).
# NEVER fall back to `prisma db push --accept-data-loss` unless the operator
# explicitly sets ALLOW_DATA_LOSS=1 (destructive schema repair only).
#
# Migrations fail CLOSED: starting the backend against an outdated schema turns
# a failed upgrade into runtime 500s on a container that still reports healthy
# (audit P2/C9). Set ALLOW_MIGRATE_CONTINUE=1 to opt out for a one-off boot.
#
# Prefer the image-local Prisma CLI (shipped in node_modules) over `npx`, which
# may attempt a network fetch when the package is missing and fails offline.
run_prisma() {
    if command -v prisma >/dev/null 2>&1; then
        prisma "$@"
    elif [ -x ./node_modules/.bin/prisma ]; then
        ./node_modules/.bin/prisma "$@"
    elif [ -f ./node_modules/prisma/build/index.js ]; then
        node ./node_modules/prisma/build/index.js "$@"
    else
        echo "==> Error: prisma CLI not found in image" >&2
        return 127
    fi
}

migration_failed() {
    echo "==> Error: $1" >&2
    if [ "${ALLOW_MIGRATE_CONTINUE:-0}" = "1" ]; then
        echo "==> ALLOW_MIGRATE_CONTINUE=1 set — starting despite failed migrations." >&2
        return 0
    fi
    echo "==> Refusing to start with an unmigrated database." >&2
    echo "==> Fix the database/migrations, or set ALLOW_MIGRATE_CONTINUE=1 to start anyway." >&2
    return 1
}

if [ -n "$DATABASE_URL" ]; then
    echo "==> Running database migrations..."
    if run_prisma migrate deploy --config prisma/prisma.config.ts; then
        echo "==> Migrations complete."
    else
        if [ "${ALLOW_DATA_LOSS:-0}" = "1" ]; then
            echo "==> migrate deploy failed; ALLOW_DATA_LOSS=1 set — running prisma db push --accept-data-loss"
            if run_prisma db push --config prisma/prisma.config.ts --accept-data-loss; then
                echo "==> Destructive schema push complete."
            else
                migration_failed "migrate deploy and db push --accept-data-loss both failed." || exit 1
            fi
        else
            migration_failed "migrate deploy failed; refusing destructive db push. Set ALLOW_DATA_LOSS=1 to allow prisma db push --accept-data-loss, or fix migrations manually." || exit 1
        fi
    fi

    if [ "${CATALYST_RBAC_AUTO_MIGRATE:-1}" = "1" ]; then
        if [ ! -f ./dist/scripts/migrate-role-grants.js ]; then
            migration_failed "RBAC migration CLI is missing from dist/scripts; refusing to start without the expected migration tooling." || exit 1
        else
            echo "==> Checking RBAC grants migration..."
            rbac_status=0
            node ./dist/scripts/migrate-role-grants.js --entrypoint || rbac_status=$?
            if [ "$rbac_status" -eq 2 ]; then
                echo "==> RBAC data migration deferred for manual review; legacy authorization remains active."
                echo "==> Review with: pnpm rbac:dry-run (or node dist/scripts/migrate-role-grants.js plan)."
            elif [ "$rbac_status" -ne 0 ]; then
                migration_failed "RBAC data migration failed; fix the report or set CATALYST_RBAC_AUTO_MIGRATE=0 to remain in legacy mode." || exit 1
            fi
        fi
    else
        echo "==> CATALYST_RBAC_AUTO_MIGRATE=0; retaining legacy authorization."
    fi
else
    echo "==> Warning: DATABASE_URL not set, skipping migrations."
fi

# Drop to catalyst after migrations. docker.sock membership is already applied.
if [ "$(id -u)" = "0" ]; then
    exec su-exec catalyst "$@"
fi
exec "$@"
