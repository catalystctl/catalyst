#!/usr/bin/env bash
# Release-pinning regression tests (issue #379).
#
# A versioned install must resolve one immutable release:
#   - the release-published install.sh defaults to its own tag
#   - the release manifest records multi-arch index digests for both images
#   - install.sh writes digest-pinned CATALYST_*_IMAGE refs into .env
#   - update.sh stays on the selected release instead of jumping to main
#
# Offline-safe: fixture manifests/archives and a fake curl; no registry or
# GitHub access. The fixture's digest refs deliberately differ from :latest
# and from the main archive, so a pinned install that resolved either mutable
# source instead of the release manifest fails the assertions below.
# Run directly: bash tests/32-release-pinning.test.sh
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

PASS=0
FAIL=0
pass() { PASS=$((PASS + 1)); echo "  PASS: $*"; }
fail() { FAIL=$((FAIL + 1)); echo "  FAIL: $*" >&2; }

expect_fixed() { # expect_fixed <file> <fixed-string> <description>
    if grep -qF -- "$2" "$1"; then pass "$3"; else fail "$3"; fi
}

FIXTURES="$(mktemp -d)"
trap 'rm -rf "$FIXTURES"' EXIT

BACKEND_DIGEST="sha256:$(printf 'a%.0s' {1..64})"
FRONTEND_DIGEST="sha256:$(printf 'b%.0s' {1..64})"
BACKEND_REF="ghcr.io/catalystctl/catalyst-backend@${BACKEND_DIGEST}"
FRONTEND_REF="ghcr.io/catalystctl/catalyst-frontend@${FRONTEND_DIGEST}"

# ── Manifest generator ───────────────────────────────────────────────────────
MANIFEST_OUT="$FIXTURES/generated-manifest.json"
if bash "$REPO_ROOT/scripts/release/build-install-manifest.sh" \
    --version v1.2.3 \
    --backend-digest "$BACKEND_DIGEST" \
    --frontend-digest "$FRONTEND_DIGEST" \
    --output "$MANIFEST_OUT" >/dev/null; then
    pass "manifest generator runs"
else
    fail "manifest generator runs"
fi
expect_fixed "$MANIFEST_OUT" '"tag": "v1.2.3"' "manifest records the release tag"
expect_fixed "$MANIFEST_OUT" "\"backend_ref\": \"${BACKEND_REF}\"" "manifest pins backend by digest"
expect_fixed "$MANIFEST_OUT" "\"frontend_ref\": \"${FRONTEND_REF}\"" "manifest pins frontend by digest"
if command -v jq >/dev/null 2>&1; then
    if jq -e --arg b "$BACKEND_REF" --arg f "$FRONTEND_REF" \
        '.backend_ref == $b and .frontend_ref == $f and .stack_ref == "v1.2.3"' \
        "$MANIFEST_OUT" >/dev/null; then
        pass "manifest is valid JSON with both immutable refs"
    else
        fail "manifest is valid JSON with both immutable refs"
    fi
else
    echo "  SKIP: jq not installed (JSON parse check)"
fi
if bash "$REPO_ROOT/scripts/release/build-install-manifest.sh" \
    --version 1.2.3 --backend-digest "sha256:deadbeef" \
    --frontend-digest "$FRONTEND_DIGEST" --output "$FIXTURES/bad.json" >/dev/null 2>&1; then
    fail "manifest generator rejects a short digest"
else
    pass "manifest generator rejects a short digest"
fi

# ── Compose image references ─────────────────────────────────────────────────
COMPOSE="$REPO_ROOT/catalyst-docker/docker-compose.yml"
expect_fixed "$COMPOSE" 'image: ${CATALYST_BACKEND_IMAGE:-ghcr.io/catalystctl/catalyst-backend:latest}' \
    "compose backend image is overridable and defaults to latest"
expect_fixed "$COMPOSE" 'image: ${CATALYST_FRONTEND_IMAGE:-ghcr.io/catalystctl/catalyst-frontend:latest}' \
    "compose frontend image is overridable and defaults to latest"

# ── Release workflow publishes the manifest and self-pins install.sh ─────────
WORKFLOW="$REPO_ROOT/.github/workflows/auto-version.yml"
expect_fixed "$WORKFLOW" 'INSTALL_VERSION_DEFAULT=' "release workflow rewrites the installer default"
expect_fixed "$WORKFLOW" 'publish-install-manifest:' "release workflow has a manifest job"
expect_fixed "$WORKFLOW" 'scripts/release/build-install-manifest.sh' "release workflow builds the manifest"
expect_fixed "$WORKFLOW" '/tmp/install-manifest.json' "release workflow uploads the manifest"
if grep -qE 'needs: \[[^]]*publish-install-manifest' "$WORKFLOW"; then
    pass "release publication waits for the manifest"
else
    fail "release publication waits for the manifest"
fi

# ── install.sh: release asset defaults to its own tag ────────────────────────
make_install_lib() { # make_install_lib <source-install.sh> <output-lib.sh>
    sed '/^main "\$@"$/d' "$1" > "$2"
}
make_install_lib "$REPO_ROOT/install.sh" "$FIXTURES/install-main-lib.sh"
MAIN_DEFAULT="$(SRC="$FIXTURES/install-main-lib.sh" env -u INSTALL_VERSION \
    bash -c 'source "$SRC" >/dev/null 2>&1; printf "%s" "$INSTALL_VERSION"')"
if [[ "$MAIN_DEFAULT" == "main" ]]; then
    pass "source install.sh still defaults to main"
else
    fail "source install.sh defaults to '$MAIN_DEFAULT', expected main"
fi

cp "$REPO_ROOT/install.sh" "$FIXTURES/release-install.sh"
sed -i 's/^INSTALL_VERSION_DEFAULT="main"$/INSTALL_VERSION_DEFAULT="v9.9.9"/' \
    "$FIXTURES/release-install.sh"
make_install_lib "$FIXTURES/release-install.sh" "$FIXTURES/release-install-lib.sh"
RELEASE_DEFAULT="$(SRC="$FIXTURES/release-install-lib.sh" env -u INSTALL_VERSION \
    bash -c 'source "$SRC" >/dev/null 2>&1; printf "%s" "$INSTALL_VERSION"')"
if [[ "$RELEASE_DEFAULT" == "v9.9.9" ]]; then
    pass "release install.sh defaults to its own tag"
else
    fail "release install.sh defaults to '$RELEASE_DEFAULT', expected v9.9.9"
fi
OVERRIDE="$(SRC="$FIXTURES/release-install-lib.sh" INSTALL_VERSION=v1.2.3 \
    bash -c 'source "$SRC" >/dev/null 2>&1; printf "%s" "$INSTALL_VERSION"')"
if [[ "$OVERRIDE" == "v1.2.3" ]]; then
    pass "explicit INSTALL_VERSION overrides the release default"
else
    fail "explicit INSTALL_VERSION overrides the release default (got '$OVERRIDE')"
fi

# ── install.sh --update carries the selected release into update.sh ──────────
UPDATE_SHIM="$FIXTURES/update-shim.sh"
cat > "$UPDATE_SHIM" <<'EOF'
#!/usr/bin/env bash
printf '%s' "$*" > "$ARGS_FILE"
EOF
chmod +x "$UPDATE_SHIM"
PHASE_UPDATE_BIN="$FIXTURES/phase-update-bin"
mkdir -p "$PHASE_UPDATE_BIN"
cat > "$PHASE_UPDATE_BIN/curl" <<'EOF'
#!/usr/bin/env bash
out=""
url=""
while [[ $# -gt 0 ]]; do
    case "$1" in
        -o) out="$2"; shift 2 ;;
        -*) shift ;;
        *) url="$1"; shift ;;
    esac
done
if [[ "$url" == *.sha256 ]]; then
    # Release-published update.sh checksum (audit A4).
    digest="$(sha256sum "$UPDATE_SHIM" | awk '{print $1}')"
    printf '%s  %s\n' "$digest" "$(basename "${url%.sha256}")" > "$out"
else
    cp "$UPDATE_SHIM" "$out"
fi
EOF
chmod +x "$PHASE_UPDATE_BIN/curl"

setup_phase_update() { # setup_phase_update <dir>
    mkdir -p "$1/catalyst-docker"
    echo 'services: {}' > "$1/catalyst-docker/docker-compose.yml"
    # A pre-fix updater: it does not understand --version/--branch and would
    # fail if the installer passed them without refreshing it first.
    cat > "$1/catalyst-docker/update.sh" <<'EOF'
#!/usr/bin/env bash
printf 'stale' > "$ARGS_FILE"
EOF
    chmod +x "$1/catalyst-docker/update.sh"
}

PHASE_RELEASE_DIR="$FIXTURES/phase-update-release"
setup_phase_update "$PHASE_RELEASE_DIR"
FIXTURE_DIR="$FIXTURES" SRC="$FIXTURES/release-install-lib.sh" \
    PATH="$PHASE_UPDATE_BIN:$PATH" UPDATE_SHIM="$UPDATE_SHIM" \
    ARGS_FILE="$PHASE_RELEASE_DIR/args" env -u INSTALL_VERSION bash -c '
        set -euo pipefail
        source "$SRC" >/dev/null 2>&1
        trap - ERR
        TARGET_DIR=catalyst-docker
        DRY_RUN=false
        cd "$FIXTURE_DIR/phase-update-release"
        phase_update >/dev/null
    '
expect_fixed "$PHASE_RELEASE_DIR/args" "--version v9.9.9" \
    "release install.sh --update updates to its own release"

PHASE_MAIN_DIR="$FIXTURES/phase-update-main"
setup_phase_update "$PHASE_MAIN_DIR"
FIXTURE_DIR="$FIXTURES" SRC="$FIXTURES/install-main-lib.sh" \
    PATH="$PHASE_UPDATE_BIN:$PATH" UPDATE_SHIM="$UPDATE_SHIM" \
    ARGS_FILE="$PHASE_MAIN_DIR/args" env -u INSTALL_VERSION bash -c '
        set -euo pipefail
        source "$SRC" >/dev/null 2>&1
        trap - ERR
        TARGET_DIR=catalyst-docker
        DRY_RUN=false
        cd "$FIXTURE_DIR/phase-update-main"
        phase_update >/dev/null
    '
if [[ "$(cat "$PHASE_MAIN_DIR/args")" == "stale" ]]; then
    pass "source install.sh --update leaves the installed updater and release alone"
else
    fail "source install.sh --update leaves the installed updater and release alone (args: $(cat "$PHASE_MAIN_DIR/args"))"
fi

FIXTURE_DIR="$FIXTURES" SRC="$FIXTURES/install-main-lib.sh" INSTALL_VERSION=v1.2.3 \
    PATH="$PHASE_UPDATE_BIN:$PATH" UPDATE_SHIM="$UPDATE_SHIM" \
    ARGS_FILE="$PHASE_MAIN_DIR/args" bash -c '
        set -euo pipefail
        source "$SRC" >/dev/null 2>&1
        trap - ERR
        TARGET_DIR=catalyst-docker
        DRY_RUN=false
        cd "$FIXTURE_DIR/phase-update-main"
        phase_update >/dev/null
    '
expect_fixed "$PHASE_MAIN_DIR/args" "--version v1.2.3" \
    "explicit INSTALL_VERSION is carried into update.sh"

FIXTURE_DIR="$FIXTURES" SRC="$FIXTURES/install-main-lib.sh" INSTALL_VERSION=main \
    PATH="$PHASE_UPDATE_BIN:$PATH" UPDATE_SHIM="$UPDATE_SHIM" \
    ARGS_FILE="$PHASE_MAIN_DIR/args" bash -c '
        set -euo pipefail
        source "$SRC" >/dev/null 2>&1
        trap - ERR
        TARGET_DIR=catalyst-docker
        DRY_RUN=false
        cd "$FIXTURE_DIR/phase-update-main"
        phase_update >/dev/null
    '
expect_fixed "$PHASE_MAIN_DIR/args" "--branch main" \
    "explicit INSTALL_VERSION=main switches the updater to the branch"

# ── Fixture release: archive + manifest ──────────────────────────────────────
mkdir -p "$FIXTURES/archive/catalyst-1.0.0/catalyst-docker" \
         "$FIXTURES/archive-main/catalyst-main/catalyst-docker" \
         "$FIXTURES/bin" "$FIXTURES/install-work"
echo 'services: {}' > "$FIXTURES/archive/catalyst-1.0.0/catalyst-docker/docker-compose.yml"
echo 'NODE_ENV=production' > "$FIXTURES/archive/catalyst-1.0.0/catalyst-docker/.env.example"
echo 'services: {}' > "$FIXTURES/archive-main/catalyst-main/catalyst-docker/docker-compose.yml"
echo 'NODE_ENV=production' > "$FIXTURES/archive-main/catalyst-main/catalyst-docker/.env.example"
tar -czf "$FIXTURES/tag.tar.gz" -C "$FIXTURES/archive" catalyst-1.0.0
tar -czf "$FIXTURES/main.tar.gz" -C "$FIXTURES/archive-main" catalyst-main

# Release-published stack archive asset + checksum (audit A4).
mkdir -p "$FIXTURES/stack-asset/catalyst-docker"
echo 'services: {stack-asset: true}' > "$FIXTURES/stack-asset/catalyst-docker/docker-compose.yml"
echo 'NODE_ENV=production' > "$FIXTURES/stack-asset/catalyst-docker/.env.example"
tar -czf "$FIXTURES/stack.tar.gz" -C "$FIXTURES/stack-asset" catalyst-docker
( cd "$FIXTURES" && sha256sum stack.tar.gz | awk '{print $1 "  catalyst-docker-v1.0.0.tar.gz"}' > stack.tar.gz.sha256 )
# A different archive used to simulate a tampered release asset.
mkdir -p "$FIXTURES/stack-tampered/catalyst-docker"
echo 'services: {tampered: true}' > "$FIXTURES/stack-tampered/catalyst-docker/docker-compose.yml"
tar -czf "$FIXTURES/stack-tampered.tar.gz" -C "$FIXTURES/stack-tampered" catalyst-docker
printf '%064d  catalyst-docker-v1.0.0.tar.gz\n' 0 > "$FIXTURES/bad-stack.sha256"
cat > "$FIXTURES/install-manifest.json" <<EOF
{
  "schema_version": 1,
  "version": "1.0.0",
  "tag": "v1.0.0",
  "github_repository": "catalystctl/catalyst",
  "stack_ref": "v1.0.0",
  "backend_ref": "${BACKEND_REF}",
  "frontend_ref": "${FRONTEND_REF}"
}
EOF

# Fake curl: serves the fixture archive/manifest and records URLs. Set
# FAKE_MANIFEST_MISSING=1 to exercise the pre-manifest registry fallback.
cat > "$FIXTURES/bin/curl" <<'EOF'
#!/usr/bin/env bash
out=""
url=""
while [[ $# -gt 0 ]]; do
    case "$1" in
        -o) out="$2"; shift 2 ;;
        --max-time) shift 2 ;;
        -H) shift 2 ;;
        -*) shift ;;
        *) url="$1"; shift ;;
    esac
done
printf '%s\n' "$url" >> "${FIXTURE_DIR}/urls.log"
case "$url" in
    *"/archive/refs/tags/v1.0.0.tar.gz") cp "${FIXTURE_DIR}/tag.tar.gz" "$out" ;;
    *"/archive/refs/heads/main.tar.gz") cp "${FIXTURE_DIR}/main.tar.gz" "$out" ;;
    *"/releases/download/v1.0.0/catalyst-docker-v1.0.0.tar.gz.sha256")
        if [[ "${FAKE_STACK_CHECKSUM_BAD:-0}" == "1" ]]; then
            cp "${FIXTURE_DIR}/bad-stack.sha256" "$out"
        else
            cp "${FIXTURE_DIR}/stack.tar.gz.sha256" "$out"
        fi
        ;;
    *"/releases/download/v1.0.0/catalyst-docker-v1.0.0.tar.gz")
        if [[ "${FAKE_STACK_ASSET:-0}" == "1" ]]; then
            if [[ "${FAKE_STACK_TAMPERED:-0}" == "1" ]]; then
                cp "${FIXTURE_DIR}/stack-tampered.tar.gz" "$out"
            else
                cp "${FIXTURE_DIR}/stack.tar.gz" "$out"
            fi
        else
            exit 22
        fi
        ;;
    *"/releases/download/v1.0.0/install-manifest.json")
        if [[ "${FAKE_MANIFEST_MISSING:-0}" == "1" ]]; then exit 22; fi
        cp "${FIXTURE_DIR}/install-manifest.json" "$out" ;;
    *"ghcr.io/token"*"catalyst-backend"*) echo '{"token":"backend-token"}' ;;
    *"ghcr.io/token"*"catalyst-frontend"*) echo '{"token":"frontend-token"}' ;;
    *"ghcr.io/v2/catalystctl/catalyst-backend/manifests/v1.0.0")
        printf 'HTTP/2 200\r\nDocker-Content-Digest: %s\r\n\r\n' "$BACKEND_DIGEST" ;;
    *"ghcr.io/v2/catalystctl/catalyst-frontend/manifests/v1.0.0")
        printf 'HTTP/2 200\r\nDocker-Content-Digest: %s\r\n\r\n' "$FRONTEND_DIGEST" ;;
    *"api.github.com"*) echo '{"sha":"0123456789abcdef"}' ;;
    *) echo "unexpected url: $url" >&2; exit 22 ;;
esac
EOF
chmod +x "$FIXTURES/bin/curl"

# ── Pinned install: tag archive + digest-pinned .env ─────────────────────────
: > "$FIXTURES/urls.log"
if FIXTURE_DIR="$FIXTURES" PATH="$FIXTURES/bin:$PATH" SRC="$FIXTURES/install-main-lib.sh" \
    bash -c '
        set -euo pipefail
        source "$SRC" >/dev/null 2>&1
        trap - ERR
        INSTALL_VERSION=v1.0.0
        BRANCH=main
        TARGET_DIR=catalyst-docker
        DRY_RUN=false
        cd "$FIXTURE_DIR/install-work"
        phase_download
        printf "PUBLIC_URL=http://localhost:8080\n" > "$DEST/.env"
        phase_pin_release
    '; then
    pass "pinned install completes"
else
    fail "pinned install completes"
fi
PINNED_ENV="$FIXTURES/install-work/catalyst-docker/.env"
expect_fixed "$PINNED_ENV" "CATALYST_BACKEND_IMAGE=${BACKEND_REF}" \
    "pinned install writes the backend index digest"
expect_fixed "$PINNED_ENV" "CATALYST_FRONTEND_IMAGE=${FRONTEND_REF}" \
    "pinned install writes the frontend index digest"
expect_fixed "$PINNED_ENV" "CATALYST_INSTALL_VERSION=v1.0.0" \
    "pinned install records the selected release"
if [[ -f "$FIXTURES/install-work/catalyst-docker/.install-manifest.json" ]]; then
    pass "pinned install keeps the release manifest beside the stack"
else
    fail "pinned install keeps the release manifest beside the stack"
fi
if grep -q '/archive/refs/tags/v1.0.0.tar.gz' "$FIXTURES/urls.log" \
    && ! grep -q '/archive/refs/heads/main.tar.gz' "$FIXTURES/urls.log"; then
    pass "pinned install downloads the tag archive, not main"
else
    fail "pinned install downloads the tag archive, not main"
fi

# A branch install must clear stale pins so `docker compose pull` follows the
# branch images again (the mirror image of the pinned case above).
if FIXTURE_DIR="$FIXTURES" SRC="$FIXTURES/install-main-lib.sh" bash -c '
    set -euo pipefail
    source "$SRC" >/dev/null 2>&1
    trap - ERR
    INSTALL_VERSION=main
    BRANCH=main
    DRY_RUN=false
    DEST="$FIXTURE_DIR/install-work/catalyst-docker"
    phase_pin_release
'; then
    pass "branch install clears release pins"
else
    fail "branch install clears release pins"
fi
if grep -q '^CATALYST_BACKEND_IMAGE=$' "$PINNED_ENV" \
    && grep -q '^CATALYST_INSTALL_VERSION=$' "$PINNED_ENV" \
    && [[ ! -f "$FIXTURES/install-work/catalyst-docker/.install-manifest.json" ]]; then
    pass "branch install leaves no digest pins or release manifest"
else
    fail "branch install leaves no digest pins or release manifest"
fi

# ── Pre-manifest release: fall back to immutable registry digests ────────────
: > "$FIXTURES/urls.log"
if FIXTURE_DIR="$FIXTURES" PATH="$FIXTURES/bin:$PATH" SRC="$FIXTURES/install-main-lib.sh" \
    EXPECTED_BACKEND="$BACKEND_REF" EXPECTED_FRONTEND="$FRONTEND_REF" \
    BACKEND_DIGEST="$BACKEND_DIGEST" FRONTEND_DIGEST="$FRONTEND_DIGEST" \
    FAKE_MANIFEST_MISSING=1 bash -c '
        set -euo pipefail
        source "$SRC" >/dev/null 2>&1
        trap - ERR
        WORK_DIR="$FIXTURE_DIR/fallback"
        mkdir -p "$WORK_DIR"
        INSTALL_VERSION=v1.0.0
        resolve_release_manifest
        [[ "$PINNED_BACKEND_IMAGE" == "$EXPECTED_BACKEND" ]]
        [[ "$PINNED_FRONTEND_IMAGE" == "$EXPECTED_FRONTEND" ]]
        grep -q "\"tag\": \"v1.0.0\"" "$RELEASE_MANIFEST_FILE"
    '; then
    pass "pre-manifest release resolves immutable registry digests"
else
    fail "pre-manifest release resolves immutable registry digests"
fi

# ── Manifest validation fails closed ─────────────────────────────────────────
cat > "$FIXTURES/bad-manifest.json" <<EOF
{
  "schema_version": 1,
  "tag": "v1.0.0",
  "backend_ref": "ghcr.io/catalystctl/catalyst-backend:latest",
  "frontend_ref": "${FRONTEND_REF}"
}
EOF
if SRC="$FIXTURES/install-main-lib.sh" MANIFEST="$FIXTURES/bad-manifest.json" \
    bash -c '
        source "$SRC" >/dev/null 2>&1
        trap - ERR
        WORK_DIR="$(mktemp -d)"
        INSTALL_VERSION=v1.0.0
        resolve_release_manifest "file://$MANIFEST"
    ' >/dev/null 2>&1; then
    fail "manifest with a mutable image ref is rejected"
else
    pass "manifest with a mutable image ref is rejected"
fi

# ── update.sh: stay on the selected release ──────────────────────────────────
setup_update_dir() { # setup_update_dir <dir>
    mkdir -p "$1"
    cp "$REPO_ROOT/catalyst-docker/update.sh" "$1/update.sh"
    cp "$FIXTURES/install-manifest.json" "$1/.install-manifest.json"
    printf 'PUBLIC_URL=http://localhost:8080\nREDIS_PASSWORD=testpass\nCATALYST_INSTALL_VERSION=v1.0.0\n' > "$1/.env"
    echo 'services: {}' > "$1/docker-compose.yml"
}

UPDATE_DIR="$FIXTURES/update-pinned"
setup_update_dir "$UPDATE_DIR"
: > "$FIXTURES/urls.log"
UPDATE_OUT="$(FIXTURE_DIR="$FIXTURES" PATH="$FIXTURES/bin:$PATH" \
    bash "$UPDATE_DIR/update.sh" --dry-run 2>&1)"
if grep -q 'Update source: release v1.0.0 (pinned)' <<<"$UPDATE_OUT"; then
    pass "update.sh keeps the release recorded by install.sh"
else
    fail "update.sh keeps the release recorded by install.sh"
fi
if grep -q '/archive/refs/tags/v1.0.0.tar.gz' "$FIXTURES/urls.log" \
    && ! grep -q '/archive/refs/heads/main.tar.gz' "$FIXTURES/urls.log"; then
    pass "update.sh fetches stack files from the release tag"
else
    fail "update.sh fetches stack files from the release tag"
fi
if grep -q 'Image pins:' <<<"$UPDATE_OUT"; then
    pass "update.sh reports the immutable image pins"
else
    fail "update.sh reports the immutable image pins"
fi

: > "$FIXTURES/urls.log"
BRANCH_OUT="$(FIXTURE_DIR="$FIXTURES" PATH="$FIXTURES/bin:$PATH" \
    bash "$UPDATE_DIR/update.sh" --dry-run --branch main 2>&1)"
if grep -q 'Update source: branch main' <<<"$BRANCH_OUT" \
    && grep -q '/archive/refs/heads/main.tar.gz' "$FIXTURES/urls.log"; then
    pass "update.sh --branch explicitly switches back to a branch"
else
    fail "update.sh --branch explicitly switches back to a branch"
fi

# ── update.sh --version applies digest pins and the local manifest ───────────
APPLY_DIR="$FIXTURES/update-apply"
mkdir -p "$APPLY_DIR"
cp "$REPO_ROOT/catalyst-docker/update.sh" "$APPLY_DIR/update.sh"
printf 'PUBLIC_URL=http://localhost:8080\nREDIS_PASSWORD=testpass\n' > "$APPLY_DIR/.env"
echo 'services: {}' > "$APPLY_DIR/docker-compose.yml"
if FIXTURE_DIR="$FIXTURES" PATH="$FIXTURES/bin:$PATH" \
    bash "$APPLY_DIR/update.sh" --version v1.0.0 >/dev/null 2>&1; then
    pass "update.sh --version applies a pinned release"
else
    fail "update.sh --version applies a pinned release"
fi
expect_fixed "$APPLY_DIR/.env" "CATALYST_BACKEND_IMAGE=${BACKEND_REF}" \
    "update.sh writes the backend index digest"
expect_fixed "$APPLY_DIR/.env" "CATALYST_FRONTEND_IMAGE=${FRONTEND_REF}" \
    "update.sh writes the frontend index digest"
expect_fixed "$APPLY_DIR/.env" "CATALYST_INSTALL_VERSION=v1.0.0" \
    "update.sh records the selected release"
if [[ -f "$APPLY_DIR/.install-manifest.json" ]]; then
    pass "update.sh stores the release manifest for the next update"
else
    fail "update.sh stores the release manifest for the next update"
fi

# Pre-manifest release: update.sh must also resolve immutable digests rather
# than falling back to a mutable tag.
FALLBACK_UPDATE_DIR="$FIXTURES/update-fallback"
mkdir -p "$FALLBACK_UPDATE_DIR"
cp "$REPO_ROOT/catalyst-docker/update.sh" "$FALLBACK_UPDATE_DIR/update.sh"
printf 'PUBLIC_URL=http://localhost:8080\nREDIS_PASSWORD=testpass\n' > "$FALLBACK_UPDATE_DIR/.env"
echo 'services: {}' > "$FALLBACK_UPDATE_DIR/docker-compose.yml"
if FIXTURE_DIR="$FIXTURES" PATH="$FIXTURES/bin:$PATH" \
    BACKEND_DIGEST="$BACKEND_DIGEST" FRONTEND_DIGEST="$FRONTEND_DIGEST" \
    FAKE_MANIFEST_MISSING=1 \
    bash "$FALLBACK_UPDATE_DIR/update.sh" --version v1.0.0 >/dev/null 2>&1; then
    pass "update.sh resolves a pre-manifest release to immutable digests"
else
    fail "update.sh resolves a pre-manifest release to immutable digests"
fi
expect_fixed "$FALLBACK_UPDATE_DIR/.env" "CATALYST_BACKEND_IMAGE=${BACKEND_REF}" \
    "update.sh fallback writes the backend index digest"
expect_fixed "$FALLBACK_UPDATE_DIR/.env" "CATALYST_FRONTEND_IMAGE=${FRONTEND_REF}" \
    "update.sh fallback writes the frontend index digest"

# ── Release-published stack archive asset: checksum verification (A4) ───────
VERIFY_DIR="$FIXTURES/update-verify"
mkdir -p "$VERIFY_DIR"
cp "$REPO_ROOT/catalyst-docker/update.sh" "$VERIFY_DIR/update.sh"
printf 'PUBLIC_URL=http://localhost:8080\nREDIS_PASSWORD=testpass\n' > "$VERIFY_DIR/.env"
echo 'services: {}' > "$VERIFY_DIR/docker-compose.yml"
if FIXTURE_DIR="$FIXTURES" PATH="$FIXTURES/bin:$PATH" FAKE_STACK_ASSET=1 \
    bash "$VERIFY_DIR/update.sh" --version v1.0.0 >"$FIXTURES/verify.out" 2>&1; then
    pass "update.sh applies a verified release stack archive"
else
    fail "update.sh applies a verified release stack archive"
fi
if grep -qF 'Downloaded and verified catalyst-docker-v1.0.0.tar.gz' "$FIXTURES/verify.out" \
    && grep -qF 'stack-asset: true' "$VERIFY_DIR/docker-compose.yml"; then
    pass "update.sh installs the checksum-verified archive contents"
else
    fail "update.sh did not install the verified archive contents"
fi

BAD_DIR="$FIXTURES/update-verify-bad"
mkdir -p "$BAD_DIR"
cp "$REPO_ROOT/catalyst-docker/update.sh" "$BAD_DIR/update.sh"
printf 'PUBLIC_URL=http://localhost:8080\nREDIS_PASSWORD=testpass\n' > "$BAD_DIR/.env"
echo 'services: {}' > "$BAD_DIR/docker-compose.yml"
if FIXTURE_DIR="$FIXTURES" PATH="$FIXTURES/bin:$PATH" FAKE_STACK_ASSET=1 FAKE_STACK_CHECKSUM_BAD=1 \
    bash "$BAD_DIR/update.sh" --version v1.0.0 >"$FIXTURES/verify-bad.out" 2>&1; then
    fail "update.sh rejects an archive with a bad checksum"
else
    pass "update.sh rejects an archive with a bad checksum"
fi
if grep -qF 'services: {}' "$BAD_DIR/docker-compose.yml"; then
    pass "update.sh leaves stack files untouched when the checksum fails"
else
    fail "update.sh modified stack files after checksum failure"
fi

TAMPER_DIR="$FIXTURES/update-verify-tampered"
mkdir -p "$TAMPER_DIR"
cp "$REPO_ROOT/catalyst-docker/update.sh" "$TAMPER_DIR/update.sh"
printf 'PUBLIC_URL=http://localhost:8080\nREDIS_PASSWORD=testpass\n' > "$TAMPER_DIR/.env"
echo 'services: {}' > "$TAMPER_DIR/docker-compose.yml"
if FIXTURE_DIR="$FIXTURES" PATH="$FIXTURES/bin:$PATH" FAKE_STACK_ASSET=1 FAKE_STACK_TAMPERED=1 \
    bash "$TAMPER_DIR/update.sh" --version v1.0.0 >"$FIXTURES/verify-tamper.out" 2>&1; then
    fail "update.sh rejects a tampered release archive"
else
    pass "update.sh rejects a tampered release archive"
fi

# ── update.sh --restore: a snapshot without a release manifest unpins (#425) ──
# The backup taken before any release was selected owns neither
# .install-manifest.json nor image pins. Restoring it must restore that state,
# not leave the newer manifest behind for the next update to read.
RESTORE_DIR="$FIXTURES/restore-snapshot"
RESTORE_DEST="$FIXTURES/restore-dest"
mkdir -p "$RESTORE_DIR" "$RESTORE_DEST"
printf 'PUBLIC_URL=http://localhost:8080\nREDIS_PASSWORD=testpass\n' > "$RESTORE_DIR/.env"
echo 'services: {}' > "$RESTORE_DIR/docker-compose.yml"
printf 'operator notes\n' > "$RESTORE_DEST/notes.txt"
setup_update_dir "$RESTORE_DEST"
if FIXTURE_DIR="$FIXTURES" PATH="$FIXTURES/bin:$PATH" \
    bash "$RESTORE_DEST/update.sh" --compose-dir "$RESTORE_DEST" --restore "$RESTORE_DIR" >/dev/null 2>&1; then
    pass "update.sh --restore completes"
else
    fail "update.sh --restore completes"
fi
if [[ ! -e "$RESTORE_DEST/.install-manifest.json" ]]; then
    pass "restore removes a release manifest that the snapshot predates"
else
    fail "restore removes a release manifest that the snapshot predates"
fi
if [[ -f "$RESTORE_DEST/notes.txt" ]]; then
    pass "restore leaves unrelated operator files alone"
else
    fail "restore leaves unrelated operator files alone"
fi
: > "$FIXTURES/urls.log"
NEXT_OUT="$(FIXTURE_DIR="$FIXTURES" PATH="$FIXTURES/bin:$PATH" \
    bash "$RESTORE_DEST/update.sh" --compose-dir "$RESTORE_DEST" --dry-run 2>&1)"
if grep -q 'Update source: branch main' <<<"$NEXT_OUT" \
    && ! grep -q 'releases/download/v1.0.0' "$FIXTURES/urls.log"; then
    pass "the next default update follows the branch after the restore"
else
    fail "the next default update follows the branch after the restore"
fi

# The mirror case: a snapshot that does carry a manifest restores it as-is.
RESTORE_PINNED="$FIXTURES/restore-pinned"
mkdir -p "$RESTORE_PINNED"
printf 'operator notes\n' > "$RESTORE_PINNED/notes.txt"
if FIXTURE_DIR="$FIXTURES" PATH="$FIXTURES/bin:$PATH" \
    bash "$RESTORE_DEST/update.sh" --compose-dir "$RESTORE_PINNED" \
        --restore "$UPDATE_DIR" >/dev/null 2>&1 \
    && cmp -s "$UPDATE_DIR/.install-manifest.json" "$RESTORE_PINNED/.install-manifest.json"; then
    pass "restore keeps a release manifest that is part of the snapshot"
else
    fail "restore keeps a release manifest that is part of the snapshot"
fi

# ── shellcheck the touched scripts ───────────────────────────────────────────
if command -v shellcheck >/dev/null 2>&1; then
    if shellcheck -S warning "$REPO_ROOT/install.sh" "$REPO_ROOT/catalyst-docker/update.sh" \
        "$REPO_ROOT/scripts/release/build-install-manifest.sh" "$0"; then
        pass "shellcheck clean (install.sh, update.sh, manifest builder, test)"
    else
        fail "shellcheck reported warnings"
    fi
else
    echo "  SKIP: shellcheck not installed"
fi

echo ""
echo "release-pinning: $PASS passed, $FAIL failed"
exit "$FAIL"