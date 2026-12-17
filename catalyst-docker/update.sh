#!/usr/bin/env bash
# =============================================================================
# Catalyst — catalyst-docker updater
#
# Brings the local compose stack files up to date with the upstream repo:
#   - Downloads the selected release's (or branch's) catalyst-docker/ tree
#   - Backs up the current directory before touching anything
#   - Replaces stack files (compose, nginx, caddy, traefik, diagnose.sh, ...)
#   - Preserves .env and docker-compose.override.yml untouched
#   - Appends new .env variables from .env.example (existing values kept)
#   - Applies known file renames (e.g. nginx/default.conf → .template)
#   - Keeps a versioned install on its release: the tag recorded by install.sh
#     is reused unless --version or --branch explicitly selects another source
#
# Image references for a pinned release are updated to the release manifest's
# immutable index digests. The images themselves are NOT pulled here — run
# `docker compose pull && docker compose up -d` afterwards.
#
# Usage:
#   bash update.sh                              # update from the selected release/branch
#   bash update.sh --dry-run                    # show what would change
#   bash update.sh --version v1.92.0            # switch to a pinned release
#   bash update.sh --branch develop             # update from another branch
#   bash update.sh --from /path/to/repo         # update from a local tree
#   bash update.sh --compose-dir ~/catalyst-docker  # target another install
#   bash update.sh --restore BACKUP_DIR         # restore a previous backup
#   bash update.sh --no-backup --no-db-dump     # host update service owns backups
#
# Exit codes: 0 ok, 1 failure, 130 interrupted.
# =============================================================================

set -euo pipefail

# ── Config ────────────────────────────────────────────────────────────────────
REPO="catalystctl/catalyst"
BRANCH="main"
BRANCH_EXPLICIT=false
REQUESTED_VERSION=""
TARGET_DIR="catalyst-docker"
RELEASE_MANIFEST_NAME="install-manifest.json"
# Number of stack-file backups kept next to the install (audit D2/P3).
BACKUP_KEEP="${CATALYST_BACKUP_KEEP:-5}"
# Commit recorded in the release manifest (when present) for the stack tree.
STACK_COMMIT=""
# Set when the release publishes a checksum-verified stack archive asset.
STACK_ARCHIVE_VERIFIED=false

# Resolved below: which ref to fetch and whether image pins are set/cleared.
UPDATE_REF="$BRANCH"
UPDATE_PINNED=false
PIN_MODE="clear"   # set = write release digests, clear = follow branch images,
                   # keep = leave .env pins alone (local --from updates)
PINNED_BACKEND_IMAGE=""
PINNED_FRONTEND_IMAGE=""

# Old path → new path. Applied after the update: if the old file still exists
# (install predates the rename) it is removed and the fact is reported.
RENAMES=(
    "nginx/default.conf|nginx/default.conf.template"
)

# Files that are never overwritten (user configuration).
PRESERVE=(
    ".env"
    "docker-compose.override.yml"
    ".install-manifest.json"
)

# ── UI helpers (match install.sh style) ──────────────────────────────────────
if [[ -t 1 ]]; then
    BLD=$'\e[1m'; DIM=$'\e[2m'; GRN=$'\e[32m'; YLW=$'\e[33m'; CYN=$'\e[36m'; RED=$'\e[31m'; RST=$'\e[0m'
else
    BLD=""; DIM=""; GRN=""; YLW=""; CYN=""; RED=""; RST=""
fi
step() { echo -e "\n${CYN}▸ $*${RST}"; }
ok()   { echo -e "  ${GRN}✓${RST} $*"; }
info() { echo -e "  ${DIM}ℹ${RST} $*"; }
warn() { echo -e "  ${YLW}⚠${RST} $*"; }
err()  { echo -e "  ${RED}✗${RST} $*" >&2; }

# Read a KEY=value from an env file (value may contain '=').
env_get() {
    local env_file="$1" key="$2"
    grep "^${key}=" "$env_file" 2>/dev/null | head -n1 | cut -d= -f2- || true
}

# Set KEY=value in an env file without sed replacement pitfalls.
env_set() {
    local env_file="$1" key="$2" value="${3:-}" tmp
    touch "$env_file"
    tmp="$(mktemp)"
    ENV_SET_KEY="$key" ENV_SET_VAL="$value" awk '
        BEGIN { done = 0 }
        {
            stripped = $0
            sub(/^[ \t]+/, "", stripped)
            if (stripped ~ "^#?[ \t]*" ENVIRON["ENV_SET_KEY"] "=") {
                if (done == 0) {
                    print ENVIRON["ENV_SET_KEY"] "=" ENVIRON["ENV_SET_VAL"]
                    done = 1
                }
                next
            }
            print
        }
        END { if (done == 0) print ENVIRON["ENV_SET_KEY"] "=" ENVIRON["ENV_SET_VAL"] }
    ' "$env_file" > "$tmp"
    cat "$tmp" > "$env_file"
    rm -f "$tmp"
    chmod 600 "$env_file" 2>/dev/null || true
}

# Read a flat "key": "value" pair from the release manifest (no jq on host).
manifest_get() {
    local file="$1" key="$2"
    sed -n "s/^[[:space:]]*\"${key}\"[[:space:]]*:[[:space:]]*\"\([^\"]*\)\".*/\1/p" "$file" | head -n 1
}

# True for an immutable image reference (repository@sha256:<64 hex>).
is_digest_image_ref() {
    [[ "${1:-}" =~ ^[^[:space:]]+@sha256:[0-9a-f]{64}$ ]]
}

# Verify a file against an expected SHA-256 hex digest using openssl (already a
# hard dependency) or sha256sum when available. Returns 1 on mismatch.
verify_sha256_file() {
    local file="$1" expected actual=""
    expected="$(printf '%s' "$2" | tr -d '[:space:]' | tr 'A-F' 'a-f')"
    [[ "$expected" =~ ^[0-9a-f]{64}$ ]] || return 1
    if command -v sha256sum >/dev/null 2>&1; then
        actual="$(sha256sum -- "$file" 2>/dev/null | awk '{print $1}')"
    elif command -v openssl >/dev/null 2>&1; then
        actual="$(openssl dgst -sha256 -r -- "$file" 2>/dev/null | awk '{print $1}')"
    fi
    [[ -n "$actual" && "$actual" = "$expected" ]]
}

# Optional fail-closed provenance verification (audit A4): set
# CATALYST_VERIFY_ATTESTATION=1 to require `gh attestation verify` to succeed
# for the downloaded release artifact against this repository.
verify_attestation_if_requested() {
    local artifact="$1"
    [[ "${CATALYST_VERIFY_ATTESTATION:-0}" == "1" ]] || return 0
    if ! command -v gh >/dev/null 2>&1; then
        err "CATALYST_VERIFY_ATTESTATION=1 requires the GitHub CLI (gh) on PATH"
        exit 1
    fi
    step "Verifying build attestation for $(basename "$artifact")"
    if ! gh attestation verify "$artifact" --repo "$REPO" >/dev/null 2>&1; then
        err "Attestation verification failed for $(basename "$artifact") — refusing to continue"
        exit 1
    fi
    ok "Attestation verified"
}

# Optional fail-closed OCI signature verification (audit A3/A4): set
# CATALYST_VERIFY_SIGNATURE=1 to require keyless cosign signatures from this
# repository's release workflow.
verify_image_signature_if_requested() {
    local image_ref="$1"
    [[ "${CATALYST_VERIFY_SIGNATURE:-0}" == "1" ]] || return 0
    if ! command -v cosign >/dev/null 2>&1; then
        err "CATALYST_VERIFY_SIGNATURE=1 requires cosign on PATH"
        exit 1
    fi
    step "Verifying image signature for ${image_ref}"
    if ! cosign verify "$image_ref" \
        --certificate-identity-regexp "^https://github.com/${REPO}/" \
        --certificate-oidc-issuer "https://token.actions.githubusercontent.com" >/dev/null 2>&1; then
        err "cosign verification failed for ${image_ref}"
        exit 1
    fi
    ok "Image signature verified"
}

# Print the compose command available on this host (empty when none).
detect_compose_cmd() {
    if command -v docker >/dev/null 2>&1 && docker compose version >/dev/null 2>&1; then
        printf '%s' "docker compose"
    elif command -v docker-compose >/dev/null 2>&1; then
        printf '%s' "docker-compose"
    elif command -v podman >/dev/null 2>&1 && podman compose version >/dev/null 2>&1; then
        printf '%s' "podman compose"
    elif command -v podman-compose >/dev/null 2>&1; then
        printf '%s' "podman-compose"
    fi
}

# Resolve an image tag to its immutable registry digest (repository@sha256:...).
# Used only for releases published before install-manifest.json existed.
resolve_image_digest() {
    local image="$1" tag="$2" token digest
    token="$(curl -fsSL --max-time 30 \
        "https://ghcr.io/token?service=ghcr.io&scope=repository:${image}:pull" 2>/dev/null \
        | sed -n 's/.*"token"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' | head -n 1)"
    [[ -n "$token" ]] || return 1

    digest="$(curl -fsSLI --max-time 30 \
        -H "Authorization: Bearer ${token}" \
        -H "Accept: application/vnd.oci.image.index.v1+json" \
        -H "Accept: application/vnd.docker.distribution.manifest.list.v2+json" \
        "https://ghcr.io/v2/${image}/manifests/${tag}" 2>/dev/null \
        | awk 'tolower($1) == "docker-content-digest:" {gsub(/\r/, ""); print $2; exit}')"
    is_digest_image_ref "ghcr.io/${image}@${digest}" || return 1
    printf '%s' "ghcr.io/${image}@${digest}"
}

# Write a local manifest when a pre-manifest release had to be resolved through
# the registry, so the next update stays on the same immutable references.
write_local_manifest() {
    local file="$1"
    cat > "$file" <<EOF
{
  "schema_version": 1,
  "version": "${UPDATE_REF#v}",
  "tag": "${UPDATE_REF}",
  "github_repository": "${REPO}",
  "stack_ref": "${UPDATE_REF}",
  "backend_ref": "${PINNED_BACKEND_IMAGE}",
  "frontend_ref": "${PINNED_FRONTEND_IMAGE}"
}
EOF
}

# Decide which upstream ref to follow. Explicit --version/--branch wins;
# otherwise keep the release this install was pinned to. A plain --from update
# leaves the existing image pins alone.
resolve_update_source() {
    UPDATE_REF="$BRANCH"
    UPDATE_PINNED=false
    PIN_MODE="clear"

    if [[ -n "$REQUESTED_VERSION" ]]; then
        UPDATE_REF="$REQUESTED_VERSION"
        UPDATE_PINNED=true
        PIN_MODE="set"
    elif $BRANCH_EXPLICIT; then
        UPDATE_REF="$BRANCH"
        PIN_MODE="clear"
    else
        local stored=""
        if [[ -f "$COMPOSE_DIR/.install-manifest.json" ]]; then
            stored="$(manifest_get "$COMPOSE_DIR/.install-manifest.json" tag)"
        fi
        if [[ -z "$stored" && -f "$COMPOSE_DIR/.env" ]]; then
            stored="$(env_get "$COMPOSE_DIR/.env" CATALYST_INSTALL_VERSION)"
        fi
        if [[ -n "$stored" && "$stored" != "main" ]]; then
            UPDATE_REF="$stored"
            UPDATE_PINNED=true
            PIN_MODE="set"
        fi
    fi

    if [[ -n "$FROM_DIR" && -z "$REQUESTED_VERSION" ]] && ! $BRANCH_EXPLICIT; then
        PIN_MODE="keep"
    fi
}

# Fetch and validate the release manifest for a pinned update.
resolve_pinned_manifest() {
    local url="https://github.com/${REPO}/releases/download/${UPDATE_REF}/${RELEASE_MANIFEST_NAME}"
    local file="${WORK_DIR}/${RELEASE_MANIFEST_NAME}"

    step "Fetching release manifest for ${UPDATE_REF}"
    if curl -fsSL --max-time 30 "$url" -o "$file" 2>/dev/null; then
        local manifest_tag backend_ref frontend_ref stack_commit
        manifest_tag="$(manifest_get "$file" tag)"
        backend_ref="$(manifest_get "$file" backend_ref)"
        frontend_ref="$(manifest_get "$file" frontend_ref)"
        stack_commit="$(manifest_get "$file" stack_commit)"
        if [[ -n "$stack_commit" ]]; then
            if [[ ! "$stack_commit" =~ ^[0-9a-f]{40}$ ]]; then
                err "Install manifest has an invalid stack_commit: ${stack_commit}"
                exit 1
            fi
            STACK_COMMIT="$stack_commit"
        fi
        if [[ -n "$manifest_tag" && "$manifest_tag" != "$UPDATE_REF" ]]; then
            err "Install manifest is for ${manifest_tag}, not ${UPDATE_REF}"
            exit 1
        fi
        if ! is_digest_image_ref "$backend_ref" || ! is_digest_image_ref "$frontend_ref"; then
            err "Install manifest is missing digest-pinned backend/frontend images"
            exit 1
        fi
        verify_attestation_if_requested "$file"
        verify_image_signature_if_requested "$backend_ref"
        verify_image_signature_if_requested "$frontend_ref"
        PINNED_BACKEND_IMAGE="$backend_ref"
        PINNED_FRONTEND_IMAGE="$frontend_ref"
        ok "Release manifest: backend ${backend_ref##*@}, frontend ${frontend_ref##*@}"
    else
        # Pre-manifest release: resolve its version tags to immutable digests.
        warn "No ${RELEASE_MANIFEST_NAME} published for ${UPDATE_REF}"
        info "Resolving ${UPDATE_REF} image tags to immutable digests..."
        local owner="${REPO%%/*}" backend_ref frontend_ref
        backend_ref="$(resolve_image_digest "${owner}/catalyst-backend" "$UPDATE_REF")" || true
        frontend_ref="$(resolve_image_digest "${owner}/catalyst-frontend" "$UPDATE_REF")" || true
        if ! is_digest_image_ref "$backend_ref" || ! is_digest_image_ref "$frontend_ref"; then
            err "Could not resolve immutable image digests for ${UPDATE_REF}"
            err "Expected a release manifest at: ${url}"
            exit 1
        fi
        PINNED_BACKEND_IMAGE="$backend_ref"
        PINNED_FRONTEND_IMAGE="$frontend_ref"
        write_local_manifest "$file"
        ok "Resolved ${UPDATE_REF} images from registry digests"
    fi
}

usage() {
    sed -n '2,24p' "$0" | sed 's/^# \{0,1\}//'
    exit 0
}

# ── Args ─────────────────────────────────────────────────────────────────────
MODE="update"
NO_BACKUP=false
NO_DB_DUMP=false
FROM_DIR=""
DRY_RUN=false
RESTORE_DIR=""
while [[ $# -gt 0 ]]; do
    case "$1" in
        -h|--help)     usage ;;
        --dry-run)     DRY_RUN=true; shift ;;
        --from)        FROM_DIR="${2:?--from needs a directory}"; shift 2 ;;
        --branch)      BRANCH="${2:?--branch needs a value}"; BRANCH_EXPLICIT=true; shift 2 ;;
        --version)     REQUESTED_VERSION="${2:?--version needs a value}"; shift 2 ;;
        --compose-dir) UPDATE_COMPOSE_DIR="${2:?--compose-dir needs a directory}"; shift 2 ;;
        --restore)     MODE="restore"; RESTORE_DIR="${2:?--restore needs a backup directory}"; shift 2 ;;
        --no-backup)   NO_BACKUP=true; shift ;;
        --no-db-dump)  NO_DB_DUMP=true; shift ;;
        *)             err "Unknown option: $1"; usage ;;
    esac
done

# Target directory: --compose-dir flag > UPDATE_COMPOSE_DIR env > the script's
# own directory (the normal case — update.sh is deployed inside catalyst-docker/).
# --compose-dir matches diagnose.sh's convention for remote/old installs.
COMPOSE_DIR="${UPDATE_COMPOSE_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)}"
cd "$COMPOSE_DIR"

# Share the host update service lock (review S14) so a manual run cannot race
# a timer or panel-triggered update. The host service already holds it when it
# calls us (CATALYST_UPDATE_LOCK_HELD=1).
if [[ "${CATALYST_UPDATE_LOCK_HELD:-0}" != "1" && -d /var/lib/catalyst-update && -w /var/lib/catalyst-update ]]; then
    exec 9>/var/lib/catalyst-update/update.lock
    if ! flock -n 9; then
        err "Another Catalyst update is running (host update service). Try again later."
        exit 1
    fi
fi

# ── Restore mode: copy a backup back over the live directory ─────────────────
if [[ "$MODE" == "restore" ]]; then
    if [[ ! -d "$RESTORE_DIR" ]]; then
        err "Backup directory not found: $RESTORE_DIR"
        exit 1
    fi
    step "Restoring from $RESTORE_DIR"
    if $DRY_RUN; then
        diff -rq "$RESTORE_DIR" . 2>/dev/null | head -30 || true
        ok "Dry run — nothing changed"
        exit 0
    fi
    # Copy everything back, including .env and override files. Restore
    # overlays the backup (files added after the backup stay on disk; they
    # are inert unless the restored configs reference them).
    cp -a "$RESTORE_DIR/." "$COMPOSE_DIR/"
    # The release manifest is updater-owned metadata, not operator
    # configuration. Restoring a snapshot taken before it existed must also
    # restore its absence; left behind, the next update would select the
    # newer release again (#425). Operator files added after the snapshot stay.
    if [[ ! -e "$RESTORE_DIR/.install-manifest.json" && -e "$COMPOSE_DIR/.install-manifest.json" ]]; then
        rm -f "$COMPOSE_DIR/.install-manifest.json"
        ok "Release manifest removed — the snapshot predates it"
    fi
    ok "Restored. Review changes, then: docker compose up -d"
    exit 0
fi

# ── Update mode ───────────────────────────────────────────────────────────────
step "Catalyst stack updater ($COMPOSE_DIR)"

# Dependencies
for cmd in curl tar diff openssl; do
    command -v "$cmd" &>/dev/null || { err "$cmd is required but not installed"; exit 1; }
done

WORK_DIR="$(mktemp -d /tmp/catalyst-update.XXXXXX)"
trap 'rm -rf "$WORK_DIR"' EXIT

# ── Resolve the source: selected release (pinned) or branch ──────────────────
resolve_update_source
if $UPDATE_PINNED; then
    step "Update source: release ${UPDATE_REF} (pinned)"
else
    step "Update source: branch ${BRANCH}"
fi

# ── Get the new tree (GitHub tarball or local --from directory) ──────────────
if [[ -n "$FROM_DIR" ]]; then
    step "Using local tree: $FROM_DIR"
    if [[ -d "$FROM_DIR/$TARGET_DIR" ]]; then
        NEW_TREE="$FROM_DIR/$TARGET_DIR"
    elif [[ -f "$FROM_DIR/docker-compose.yml" ]]; then
        NEW_TREE="$FROM_DIR"
    else
        err "No $TARGET_DIR tree found under $FROM_DIR"
        exit 1
    fi
    cp -a "$NEW_TREE" "$WORK_DIR/new"
    ok "Loaded"
else
    if $UPDATE_PINNED; then
        ARCHIVE_URL="https://github.com/${REPO}/archive/refs/tags/${UPDATE_REF}.tar.gz"
    else
        ARCHIVE_URL="https://github.com/${REPO}/archive/refs/heads/${BRANCH}.tar.gz"
    fi
    # Preferred source for a pinned release: the release-published stack
    # archive plus its .sha256 asset (audit A4). Fall back to the GitHub tag
    # archive only when the release predates that asset.
    if $UPDATE_PINNED; then
        ASSET_NAME="catalyst-docker-${UPDATE_REF}.tar.gz"
        ASSET_URL="https://github.com/${REPO}/releases/download/${UPDATE_REF}/${ASSET_NAME}"
        ASSET_SUM_URL="${ASSET_URL}.sha256"
        if curl -fsSL --max-time 120 "$ASSET_URL" -o "$WORK_DIR/src.tar.gz" 2>/dev/null; then
            if ! curl -fsSL --max-time 30 "$ASSET_SUM_URL" -o "$WORK_DIR/src.tar.gz.sha256" 2>/dev/null; then
                err "Release archive downloaded but ${ASSET_NAME}.sha256 is missing — refusing an unverified stack"
                exit 1
            fi
            ASSET_SUM="$(awk '{print $1}' "$WORK_DIR/src.tar.gz.sha256" | tr -d '[:space:]')"
            if ! verify_sha256_file "$WORK_DIR/src.tar.gz" "$ASSET_SUM"; then
                err "Stack archive checksum mismatch for ${ASSET_NAME}"
                exit 1
            fi
            verify_attestation_if_requested "$WORK_DIR/src.tar.gz"
            ok "Downloaded and verified ${ASSET_NAME}"
            STACK_ARCHIVE_VERIFIED=true
        else
            warn "No release stack archive (${ASSET_NAME}) for ${UPDATE_REF} — falling back to the GitHub tag archive (TLS only)"
            if [[ -n "$STACK_COMMIT" ]]; then
                # Pin the tag archive to the commit recorded in the manifest so
                # a moved tag cannot swap the stack under us.
                ARCHIVE_URL="https://github.com/${REPO}/archive/${STACK_COMMIT}.tar.gz"
            fi
            if ! curl -fsSL --max-time 120 "$ARCHIVE_URL" -o "$WORK_DIR/src.tar.gz"; then
                err "Download failed — check your internet connection"
                exit 1
            fi
            ok "Downloaded"
        fi
    else
        if ! curl -fsSL --max-time 120 "$ARCHIVE_URL" -o "$WORK_DIR/src.tar.gz"; then
            err "Download failed — check your internet connection"
            exit 1
        fi
        ok "Downloaded"
    fi

    if $STACK_ARCHIVE_VERIFIED; then
        # Release asset layout: catalyst-docker/... at the archive root.
        if ! tar -xzf "$WORK_DIR/src.tar.gz" -C "$WORK_DIR"; then
            err "Extraction failed — archive could not be unpacked"
            exit 1
        fi
        [[ -d "$WORK_DIR/$TARGET_DIR" ]] || { err "Extraction failed — $TARGET_DIR not in archive"; exit 1; }
        ok "Extracted"
    else
        # GitHub strips the leading "v" from a tag archive's top-level folder
        # (v1.85.2 → catalyst-1.85.2/); branch archives keep the branch name.
        if $UPDATE_PINNED; then
            archive_root="${REPO#*/}-${UPDATE_REF#v}"
        else
            archive_root="${REPO#*/}-${BRANCH}"
        fi
        if ! tar -xzf "$WORK_DIR/src.tar.gz" -C "$WORK_DIR" --strip-components=1 \
            "${archive_root}/${TARGET_DIR}/" 2>/dev/null; then
            # Fall back to whatever top-level folder the archive actually has
            # (a commit archive is catalyst-<sha>/).
            archive_root="$(tar -tzf "$WORK_DIR/src.tar.gz" 2>/dev/null | sed -n '1{s|/.*||;p;q}' || true)"
            if [[ -n "$archive_root" ]]; then
                info "Archive root is '${archive_root}' — retrying extraction"
                tar -xzf "$WORK_DIR/src.tar.gz" -C "$WORK_DIR" --strip-components=1 \
                    "${archive_root}/${TARGET_DIR}/" 2>/dev/null || true
            fi
        fi
        [[ -d "$WORK_DIR/$TARGET_DIR" ]] || { err "Extraction failed — $TARGET_DIR not in archive"; exit 1; }
        ok "Extracted"
    fi
    mv "$WORK_DIR/$TARGET_DIR" "$WORK_DIR/new"

    UPSTREAM_REV="$(curl -fsSL --max-time 10 "https://api.github.com/repos/${REPO}/commits/${UPDATE_REF}" 2>/dev/null \
        | grep -m1 '"sha"' | cut -d'"' -f4 | cut -c1-7 || true)"
    [[ -n "$UPSTREAM_REV" ]] && ok "Upstream revision: ${UPSTREAM_REV}" || true
fi

# Resolve the immutable image digests after the tree is in place so --from can
# also pin when --version is explicit.
if [[ "$PIN_MODE" == "set" ]]; then
    resolve_pinned_manifest
fi

# ── Compute the change list (new tree vs current, excluding preserved files) ─
step "Checking for changes"
CHANGES="$(diff -rq --no-dereference "$WORK_DIR/new" . 2>/dev/null || true)"
NEW_PREFIX="$WORK_DIR/new"

is_preserved() {
    local p="$1" entry
    for entry in "${PRESERVE[@]}"; do [[ "$p" == "$entry" ]] && return 0; done
    return 1
}

CHANGED_LIST=()
ADDED_LIST=()
REMOVED_LIST=()
while IFS= read -r LINE; do
    [[ -z "$LINE" ]] && continue
    case "$LINE" in
        "Files "*)
            # "Files NEWPATH and ./LOCALPATH differ"
            LOCAL="${LINE##* and }"      # "./docker-compose.yml differ"
            LOCAL="${LOCAL% differ}"     # "./docker-compose.yml"
            LOCAL="${LOCAL#./}"          # "docker-compose.yml"
            is_preserved "$LOCAL" || CHANGED_LIST+=("$LOCAL")
            ;;
        "Only in "*)
            # "Only in DIR: NAME" — DIR is on the new side or the local side
            BODY="${LINE#Only in }"
            DIR="${BODY%%: *}"
            NAME="${BODY#*: }"
            if [[ "$DIR" == "$NEW_PREFIX" || "$DIR" == "$NEW_PREFIX"/* ]]; then
                REL="${DIR#"$NEW_PREFIX"}"; REL="${REL#/}"
                P="${REL:+$REL/}$NAME"
                is_preserved "$P" || ADDED_LIST+=("$P")
            else
                if [[ "$DIR" == "." ]]; then
                    P="$NAME"
                else
                    LOCAL="${DIR#./}"
                    P="${LOCAL:+$LOCAL/}$NAME"
                fi
                is_preserved "$P" || REMOVED_LIST+=("$P")
            fi
            ;;
    esac
done <<< "$CHANGES"

# Image pins are part of the update even when no stack file changed.
PINS_CHANGED=false
if [[ "$PIN_MODE" == "set" ]]; then
    if [[ "$(env_get "$COMPOSE_DIR/.env" CATALYST_BACKEND_IMAGE)" != "$PINNED_BACKEND_IMAGE" ]]; then PINS_CHANGED=true; fi
    if [[ "$(env_get "$COMPOSE_DIR/.env" CATALYST_FRONTEND_IMAGE)" != "$PINNED_FRONTEND_IMAGE" ]]; then PINS_CHANGED=true; fi
    if [[ "$(env_get "$COMPOSE_DIR/.env" CATALYST_INSTALL_VERSION)" != "$UPDATE_REF" ]]; then PINS_CHANGED=true; fi
    if [[ ! -f "$COMPOSE_DIR/.install-manifest.json" ]]; then PINS_CHANGED=true; fi
elif [[ "$PIN_MODE" == "clear" ]]; then
    if [[ -n "$(env_get "$COMPOSE_DIR/.env" CATALYST_BACKEND_IMAGE)" ]]; then PINS_CHANGED=true; fi
    if [[ -n "$(env_get "$COMPOSE_DIR/.env" CATALYST_FRONTEND_IMAGE)" ]]; then PINS_CHANGED=true; fi
    if [[ -n "$(env_get "$COMPOSE_DIR/.env" CATALYST_INSTALL_VERSION)" ]]; then PINS_CHANGED=true; fi
    if [[ -f "$COMPOSE_DIR/.install-manifest.json" ]]; then PINS_CHANGED=true; fi
fi

if [[ ${#CHANGED_LIST[@]} -eq 0 && ${#ADDED_LIST[@]} -eq 0 && ${#REMOVED_LIST[@]} -eq 0 ]] && ! $PINS_CHANGED; then
    ok "Already up to date — nothing to do"
    exit 0
fi

if [[ ${#CHANGED_LIST[@]} -gt 0 ]]; then
    echo -e "  ${DIM}Changed:${RST}"
    printf '    %s\n' "${CHANGED_LIST[@]}"
fi
if [[ ${#ADDED_LIST[@]} -gt 0 ]]; then
    echo -e "  ${DIM}New files:${RST}"
    printf '    %s\n' "${ADDED_LIST[@]}"
fi
if [[ ${#REMOVED_LIST[@]} -gt 0 ]]; then
    echo -e "  ${DIM}No longer upstream (kept on disk):${RST}"
    printf '    %s\n' "${REMOVED_LIST[@]}"
fi
echo -e "  ${DIM}Never touched: ${PRESERVE[*]}${RST}"
if $PINS_CHANGED; then
    if [[ "$PIN_MODE" == "set" ]]; then
        echo -e "  ${DIM}Image pins:${RST} ${PINNED_BACKEND_IMAGE##*@} / ${PINNED_FRONTEND_IMAGE##*@}"
    else
        echo -e "  ${DIM}Image pins:${RST} cleared (branch images)"
    fi
fi

if $DRY_RUN; then
    ok "Dry run — nothing was changed"
    exit 0
fi

# ── Backup the current directory ─────────────────────────────────────────────
TS="$(date +%Y%m%d-%H%M%S)"
BACKUP_DIR="${COMPOSE_DIR}/../catalyst-docker-backup-${TS}"
if $NO_BACKUP; then
    # The host update service owns the snapshot (review D9); skip ours.
    BACKUP_DIR="(managed by the host update service)"
    info "Stack backup skipped (--no-backup)"
else
step "Backing up current files"
# 0700: the backup contains .env and the database dump (secrets) (audit D2).
install -d -m 0700 "$BACKUP_DIR"
chmod 700 "$BACKUP_DIR" 2>/dev/null || true
cp -a "$COMPOSE_DIR/." "$BACKUP_DIR/"
# .env holds secrets — never leave the backup copy more permissive than the original
chmod --reference="$COMPOSE_DIR/.env" "$BACKUP_DIR/.env" 2>/dev/null || chmod 600 "$BACKUP_DIR/.env" 2>/dev/null || true
ok "$BACKUP_DIR"
fi

# Prune old stack backups (audit D2/P3): keep the newest BACKUP_KEEP dirs only.
prune_old_backups() {
    local parent="$1" keep="$2" count remove i
    local -a backups=()
    mapfile -t backups < <(find "$parent" -maxdepth 1 -mindepth 1 -type d \
        -name 'catalyst-docker-backup-*' -printf '%f\n' 2>/dev/null | sort)
    count="${#backups[@]}"
    if [[ "$count" -gt "$keep" ]]; then
        remove=$((count - keep))
        for ((i = 0; i < remove; i++)); do
            rm -rf "${parent:?}/${backups[$i]}"
            info "Pruned old backup: ${backups[$i]}"
        done
    fi
}

# Pre-update database backup (audit P3): pg_dump before any stack file changes,
# stored inside the stack backup, aborting the update on failure. Skips when
# Postgres is not running (fresh install / stack stopped) — there is no data to
# lose yet.
take_db_dump() {
    local compose_str pg_user pg_db dump_file
    local -a cp_arr=()
    compose_str="$(detect_compose_cmd)"
    if [[ -z "$compose_str" ]]; then
        info "No compose runtime found — skipping pre-update database backup"
        return 0
    fi
    read -r -a cp_arr <<< "$compose_str"
    if ! ( cd "$COMPOSE_DIR" && "${cp_arr[@]}" exec -T postgres sh -c 'true' >/dev/null 2>&1 ); then
        info "Postgres container not running — skipping pre-update database backup"
        return 0
    fi
    step "Backing up database (pg_dump)"
    pg_user="$(env_get "$COMPOSE_DIR/.env" POSTGRES_USER 2>/dev/null || true)"
    pg_db="$(env_get "$COMPOSE_DIR/.env" POSTGRES_DB 2>/dev/null || true)"
    pg_user="${pg_user:-catalyst}"
    pg_db="${pg_db:-catalyst_db}"
    dump_file="${BACKUP_DIR}/postgres-${TS}.sql"
    if ( cd "$COMPOSE_DIR" && "${cp_arr[@]}" exec -T postgres \
            pg_dump -U "$pg_user" -d "$pg_db" --clean --if-exists > "$dump_file" ) \
        && [[ -s "$dump_file" ]]; then
        chmod 600 "$dump_file" 2>/dev/null || true
        ok "Database backup: $dump_file"
    else
        rm -f "$dump_file"
        err "Pre-update database backup failed — aborting before changing stack files"
        exit 1
    fi
}

if ! $NO_DB_DUMP && ! $NO_BACKUP; then
    take_db_dump
fi
if ! $NO_BACKUP; then
    prune_old_backups "$(dirname "$COMPOSE_DIR")" "$BACKUP_KEEP"
fi

# ── Apply: copy new files over, skipping preserved ones ──────────────────────
step "Updating files"
while IFS= read -r SRC; do
    REL="${SRC#"$WORK_DIR/new"/}"
    [[ -z "$REL" ]] && continue
    is_preserved "$REL" && continue
    mkdir -p "$COMPOSE_DIR/$(dirname "$REL")"
    if [[ -L "$SRC" ]]; then
        # Preserve symlinks (e.g. nginx/default.conf.template → nginx.conf).
        ln -sfn "$(readlink "$SRC")" "$COMPOSE_DIR/$REL"
    else
        # Explicit mode instead of cp -a: an untrusted archive's setuid/setgid
        # or permissive bits must never land in the compose dir (audit D2).
        # Only shell scripts are executable.
        case "$REL" in
            *.sh) install -m 0755 "$SRC" "$COMPOSE_DIR/$REL" ;;
            *)    install -m 0644 "$SRC" "$COMPOSE_DIR/$REL" ;;
        esac
    fi
done < <(find "$WORK_DIR/new" -mindepth 1 \( -type f -o -type l \))
ok "Stack files updated"

# ── Known renames: remove stale old-named files ──────────────────────────────
for R in "${RENAMES[@]}"; do
    OLD="${R%%|*}"; NEW="${R##*|}"
    if [[ -f "$COMPOSE_DIR/$OLD" && -f "$COMPOSE_DIR/$NEW" ]]; then
        rm -f "$COMPOSE_DIR/$OLD"
        ok "Migrated: $OLD → $NEW (old file removed; the backup retains it)"
    fi
done

# ── Merge new .env keys into the existing .env ───────────────────────────────
step "Merging .env"
NEW_ENV="$WORK_DIR/new/.env.example"
LOCAL_ENV="$COMPOSE_DIR/.env"
if [[ -f "$NEW_ENV" ]]; then
    touch "$LOCAL_ENV"
    ADDED_KEYS=()
    # Only uncommented keys are merged — commented ones in .env.example are
    # optional, and writing them empty would override compose defaults.
    while IFS= read -r KEY; do
        [[ -z "$KEY" ]] && continue
        if ! grep -qE "^${KEY}=" "$LOCAL_ENV"; then
            LINE="$(grep -E "^${KEY}=" "$NEW_ENV" | head -1 || true)"
            VALUE="${LINE#*=}"
            if [[ "$VALUE" == CHANGE_ME* ]]; then
                # .env.example ships placeholders for secrets the backend now
                # validates (a CHANGE_ME backup key fails closed at runtime).
                # Generate a real value instead of copying the placeholder.
                case "$KEY" in
                    # URL-safe: embedded in DATABASE_URL / REDIS_URL
                    POSTGRES_PASSWORD|REDIS_PASSWORD)
                        VALUE="$(openssl rand -base64 48 | tr -d '/+=' | head -c 32)" ;;
                    *)
                        VALUE="$(openssl rand -base64 32)" ;;
                esac
                ok "Generated a value for new secret ${KEY}"
            fi
            {
                echo ""
                echo "# Added by update.sh on $(date +%Y-%m-%d) — new upstream variable"
                echo "${KEY}=${VALUE}"
            } >> "$LOCAL_ENV"
            ADDED_KEYS+=("$KEY")
        fi
    done < <(grep -oE "^[A-Z_][A-Z0-9_]+" "$NEW_ENV" | sort -u)

    ORPHANS=()
    while IFS= read -r KEY; do
        [[ -z "$KEY" ]] && continue
        # Present upstream either active or as a commented optional var
        grep -qE "^#?\s*${KEY}=" "$NEW_ENV" || ORPHANS+=("$KEY")
    done < <(grep -oE "^[A-Z_][A-Z0-9_]+" "$LOCAL_ENV" | sort -u)

    if [[ ${#ADDED_KEYS[@]} -gt 0 ]]; then
        ok "Added new variables: ${ADDED_KEYS[*]}"
    else
        ok "No new variables to add"
    fi
    if [[ ${#ORPHANS[@]} -gt 0 ]]; then
        warn "Local variables no longer in .env.example (left in place): ${ORPHANS[*]}"
    fi
else
    warn "No .env.example in the new tree — skipping .env merge"
fi

# ── Upgrade empty required secrets left by older installs ────────────────────
# The hardened compose file requires a non-empty REDIS_PASSWORD
# (${REDIS_PASSWORD:?}); pre-hardening .env files could leave it empty for a
# no-auth Redis, which now makes compose refuse to render at all. Redis does
# not persist its requirepass, so generating one with the stack stopped is safe.
if [[ -f "$LOCAL_ENV" ]]; then
    REDIS_VALUE="$(grep -E '^REDIS_PASSWORD=' "$LOCAL_ENV" | head -1 | cut -d= -f2-)"
    if [[ -z "$REDIS_VALUE" || "$REDIS_VALUE" == CHANGE_ME* ]]; then
        REDIS_VALUE="$(openssl rand -base64 48 | tr -d '/+=' | head -c 32)"
        if grep -qE '^REDIS_PASSWORD=' "$LOCAL_ENV"; then
            sed -i "s|^REDIS_PASSWORD=.*|REDIS_PASSWORD=${REDIS_VALUE}|" "$LOCAL_ENV"
        else
            printf '\n# Required since the security hardening — redis starts with --requirepass\nREDIS_PASSWORD=%s\n' "$REDIS_VALUE" >> "$LOCAL_ENV"
        fi
        ok "Generated REDIS_PASSWORD (Redis auth is now required; Redis data does not store the password)"
    fi
fi

# ── Apply release image pins ─────────────────────────────────────────────────
if $PINS_CHANGED; then
    if [[ "$PIN_MODE" == "set" ]]; then
        step "Pinning panel images"
        LOCAL_ENV="$COMPOSE_DIR/.env"
        touch "$LOCAL_ENV"
        env_set "$LOCAL_ENV" CATALYST_BACKEND_IMAGE "$PINNED_BACKEND_IMAGE"
        env_set "$LOCAL_ENV" CATALYST_FRONTEND_IMAGE "$PINNED_FRONTEND_IMAGE"
        env_set "$LOCAL_ENV" CATALYST_INSTALL_VERSION "$UPDATE_REF"
        cp "$WORK_DIR/$RELEASE_MANIFEST_NAME" "$COMPOSE_DIR/.install-manifest.json"
        chmod 600 "$COMPOSE_DIR/.install-manifest.json" 2>/dev/null || true
        ok "Pinned panel images to ${UPDATE_REF} (immutable index digests)"
    elif [[ "$PIN_MODE" == "clear" ]]; then
        LOCAL_ENV="$COMPOSE_DIR/.env"
        if [[ -f "$LOCAL_ENV" ]]; then
            env_set "$LOCAL_ENV" CATALYST_BACKEND_IMAGE ""
            env_set "$LOCAL_ENV" CATALYST_FRONTEND_IMAGE ""
            env_set "$LOCAL_ENV" CATALYST_INSTALL_VERSION ""
        fi
        rm -f "$COMPOSE_DIR/.install-manifest.json"
        ok "Tracking branch images (no digest pins)"
    fi
fi

# ── Validate the rendered compose config ─────────────────────────────────────
step "Validating compose config"
COMPOSE_CMD="$(detect_compose_cmd)"
if [[ -n "$COMPOSE_CMD" ]]; then
    # `config` (no -q) works across docker compose v2, docker-compose v1, and
    # podman-compose; non-zero exit means the rendered config is invalid.
    # shellcheck disable=SC2086  # COMPOSE_CMD is an intentional word list ("docker compose")
    if ( cd "$COMPOSE_DIR" && $COMPOSE_CMD config >/dev/null 2>&1 ); then
        ok "docker-compose.yml is valid"
    else
        warn "docker-compose.yml validation failed — restore with:"
        warn "  bash update.sh --restore $BACKUP_DIR"
    fi
else
    warn "No compose command found — skipped validation"
fi

# ── Done ─────────────────────────────────────────────────────────────────────
echo ""
echo -e "${BLD}Update complete.${RST} To apply (pull new images + restart):"
echo -e "  ${CYN}docker compose pull${RST}"
echo -e "  ${CYN}docker compose up -d${RST}"
echo ""
echo -e "${DIM}Backup of your previous files: $BACKUP_DIR${RST}"
echo -e "${DIM}Undo if needed: bash update.sh --restore $BACKUP_DIR${RST}"
