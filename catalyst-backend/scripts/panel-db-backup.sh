#!/usr/bin/env bash
# Logical backup of the panel's own PostgreSQL database.
#
# The per-server `Backup` rows cover game data only; this dumps the panel
# database itself (users, roles, nodes, templates, audit log, server metadata
# and backup rows). The archive is a pg_dump custom-format file with a SHA-256
# sidecar, written outside the repo so it can be copied to another host.
#
# Usage:
#   DATABASE_URL=postgresql://... scripts/panel-db-backup.sh
# Env:
#   PANEL_DB_BACKUP_DIR             destination (default /var/backups/catalyst-panel)
#   PANEL_DB_BACKUP_RETENTION_DAYS  prune dumps older than N days (default 7, 0 = keep)
set -euo pipefail

find_pg_tool() {
  local name="$1" dir
  if command -v "$name" >/dev/null 2>&1; then
    command -v "$name"
    return 0
  fi
  while IFS= read -r dir; do
    if [ -x "$dir/$name" ]; then
      echo "$dir/$name"
      return 0
    fi
  done < <(ls -d /usr/lib/postgresql/*/bin /usr/pgsql-*/bin 2>/dev/null | sort -Vr || true)
  return 1
}

DATABASE_URL="${DATABASE_URL:-${1:-}}"
if [ -z "$DATABASE_URL" ]; then
  echo "panel-db-backup: DATABASE_URL (or first argument) is required" >&2
  exit 2
fi

BACKUP_DIR="${PANEL_DB_BACKUP_DIR:-/var/backups/catalyst-panel}"
RETENTION_DAYS="${PANEL_DB_BACKUP_RETENTION_DAYS:-7}"
PG_DUMP="${PG_DUMP:-$(find_pg_tool pg_dump)}"
if [ ! -x "$PG_DUMP" ] && ! command -v "$PG_DUMP" >/dev/null 2>&1; then
  echo "panel-db-backup: pg_dump not found" >&2
  exit 1
fi

mkdir -p "$BACKUP_DIR"
chmod 700 "$BACKUP_DIR" 2>/dev/null || true
umask 077

stamp="$(date -u +%Y%m%dT%H%M%SZ)"
out="$BACKUP_DIR/catalyst-panel-$stamp.dump"
tmp="$out.tmp.$$"

if ! "$PG_DUMP" --format=custom --no-owner --no-privileges \
  --dbname="$DATABASE_URL" --file="$tmp"; then
  rm -f "$tmp"
  echo "panel-db-backup: pg_dump failed" >&2
  exit 1
fi
mv "$tmp" "$out"

if command -v sha256sum >/dev/null 2>&1; then
  (cd "$BACKUP_DIR" && sha256sum "$(basename "$out")" > "$(basename "$out").sha256")
fi

# Prune old dumps (and their checksum sidecars). Ignore invalid values.
case "$RETENTION_DAYS" in
  ''|*[!0-9]*) RETENTION_DAYS=7 ;;
esac
if [ "$RETENTION_DAYS" -gt 0 ]; then
  find "$BACKUP_DIR" -maxdepth 1 -type f \
    \( -name 'catalyst-panel-*.dump' -o -name 'catalyst-panel-*.dump.sha256' \) \
    -mtime +"$RETENTION_DAYS" -delete 2>/dev/null || true
fi

echo "$out"
