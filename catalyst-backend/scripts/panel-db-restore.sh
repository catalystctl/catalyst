#!/usr/bin/env bash
# Restore the panel's own PostgreSQL database from a panel-db-backup.sh dump.
#
# Usage:
#   scripts/panel-db-restore.sh --file /var/backups/catalyst-panel/catalyst-panel-YYYY....dump \
#     [--target-url postgresql://...]
# or:
#   DATABASE_URL=postgresql://... scripts/panel-db-restore.sh <dump-file>
#
# The SHA-256 sidecar written by panel-db-backup.sh is verified before the
# restore. Stop the backend first: the restore drops and recreates every panel
# table in one transaction.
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

FILE=""
TARGET_URL="${DATABASE_URL:-}"
while [ "$#" -gt 0 ]; do
  case "$1" in
    --file|-f)
      FILE="${2:-}"
      shift 2
      ;;
    --target-url)
      TARGET_URL="${2:-}"
      shift 2
      ;;
    -h|--help)
      sed -n '2,14p' "$0"
      exit 0
      ;;
    *)
      if [ -z "$FILE" ]; then
        FILE="$1"
      elif [ -z "$TARGET_URL" ]; then
        TARGET_URL="$1"
      fi
      shift
      ;;
  esac
done

if [ -z "$FILE" ] || [ -z "$TARGET_URL" ]; then
  echo "panel-db-restore: --file <dump> and a target DATABASE_URL are required" >&2
  exit 2
fi
if [ ! -f "$FILE" ]; then
  echo "panel-db-restore: dump not found: $FILE" >&2
  exit 1
fi

if [ -f "$FILE.sha256" ]; then
  if command -v sha256sum >/dev/null 2>&1; then
    (cd "$(dirname "$FILE")" && sha256sum -c "$(basename "$FILE").sha256")
  fi
else
  echo "panel-db-restore: warning: no checksum sidecar for $FILE" >&2
fi

PG_RESTORE="${PG_RESTORE:-$(find_pg_tool pg_restore)}"
if [ ! -x "$PG_RESTORE" ] && ! command -v "$PG_RESTORE" >/dev/null 2>&1; then
  echo "panel-db-restore: pg_restore not found" >&2
  exit 1
fi
PSQL="${PSQL:-$(find_pg_tool psql)}"
if [ ! -x "$PSQL" ] && ! command -v "$PSQL" >/dev/null 2>&1; then
  echo "panel-db-restore: psql not found" >&2
  exit 1
fi

# Render the archive to SQL and apply it in one transaction via psql. Piping
# through psql (instead of pg_restore -d) lets us drop the pg_dump-17-only
# `SET transaction_timeout = 0;` header line, so a dump made by a newer client
# still restores into an older server.
set -o pipefail
"$PG_RESTORE" --clean --if-exists --no-owner --no-privileges -f - "$FILE" \
  | grep -v '^SET transaction_timeout = 0;$' \
  | "$PSQL" --dbname="$TARGET_URL" --set ON_ERROR_STOP=1 --single-transaction --quiet
