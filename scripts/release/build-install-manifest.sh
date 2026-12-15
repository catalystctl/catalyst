#!/usr/bin/env bash
# =============================================================================
# Build the release-specific install manifest.
#
# A versioned install.sh resolves its panel images through this file instead of
# mutable tags. The digests recorded here are the multi-arch INDEX digests
# produced by the release's merge-images job, so `docker compose pull` always
# resolves the exact bits that were built, smoke-tested and attested for the
# release — even after :latest moves on.
#
# Usage:
#   scripts/release/build-install-manifest.sh \
#     --version 1.92.0 \
#     --backend-digest sha256:... \
#     --frontend-digest sha256:... \
#     --output /tmp/install-manifest.json
#
# Optional:
#   --registry ghcr.io --owner catalystctl --repo catalystctl/catalyst
# =============================================================================
set -euo pipefail

REGISTRY="ghcr.io"
OWNER="catalystctl"
GITHUB_REPO="catalystctl/catalyst"
VERSION=""
BACKEND_DIGEST=""
FRONTEND_DIGEST=""
STACK_COMMIT=""
OUTPUT=""

usage() {
    sed -n '2,23p' "$0" | sed 's/^# \{0,1\}//'
    exit "${1:-0}"
}

while [[ $# -gt 0 ]]; do
    case "$1" in
        --version)         VERSION="${2:?--version needs a value}"; shift 2 ;;
        --backend-digest)  BACKEND_DIGEST="${2:?--backend-digest needs a value}"; shift 2 ;;
        --frontend-digest) FRONTEND_DIGEST="${2:?--frontend-digest needs a value}"; shift 2 ;;
        --output)          OUTPUT="${2:?--output needs a value}"; shift 2 ;;
        --registry)        REGISTRY="${2:?--registry needs a value}"; shift 2 ;;
        --owner)           OWNER="${2:?--owner needs a value}"; shift 2 ;;
        --repo)            GITHUB_REPO="${2:?--repo needs a value}"; shift 2 ;;
        --stack-commit)    STACK_COMMIT="${2:?--stack-commit needs a value}"; shift 2 ;;
        -h|--help)         usage 0 ;;
        *)                 echo "Unknown option: $1" >&2; usage 1 ;;
    esac
done

VERSION="${VERSION#v}"
if [[ ! "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+([.-][0-9A-Za-z.-]+)?$ ]]; then
    echo "Invalid --version: '${VERSION}' (expected e.g. 1.92.0)" >&2
    exit 1
fi
for pair in "backend:${BACKEND_DIGEST}" "frontend:${FRONTEND_DIGEST}"; do
    name="${pair%%:*}"
    digest="${pair#*:}"
    if [[ ! "$digest" =~ ^sha256:[0-9a-f]{64}$ ]]; then
        echo "Invalid --${name}-digest: '${digest}' (expected sha256:<64 hex>)" >&2
        exit 1
    fi
done
if [[ -n "$STACK_COMMIT" && ! "$STACK_COMMIT" =~ ^[0-9a-f]{40}$ ]]; then
    echo "Invalid --stack-commit: '${STACK_COMMIT}' (expected 40 lowercase hex)" >&2
    exit 1
fi
if [[ -z "$OUTPUT" ]]; then
    echo "--output is required" >&2
    exit 1
fi

TAG="v${VERSION}"
BACKEND_IMAGE="${REGISTRY}/${OWNER}/catalyst-backend"
FRONTEND_IMAGE="${REGISTRY}/${OWNER}/catalyst-frontend"

# Keep this flat: install.sh and update.sh parse it with a small sed helper so
# neither script needs jq on the host. stack_commit pins the stack tree to the
# release commit so a moved tag cannot swap the compose files (audit A4).
{
  printf '{\n'
  printf '  "schema_version": 1,\n'
  printf '  "version": "%s",\n' "${VERSION}"
  printf '  "tag": "%s",\n' "${TAG}"
  printf '  "github_repository": "%s",\n' "${GITHUB_REPO}"
  printf '  "stack_ref": "%s",\n' "${TAG}"
  if [[ -n "$STACK_COMMIT" ]]; then
    printf '  "stack_commit": "%s",\n' "${STACK_COMMIT}"
  fi
  printf '  "backend_image": "%s",\n' "${BACKEND_IMAGE}"
  printf '  "backend_digest": "%s",\n' "${BACKEND_DIGEST}"
  printf '  "backend_ref": "%s@%s",\n' "${BACKEND_IMAGE}" "${BACKEND_DIGEST}"
  printf '  "frontend_image": "%s",\n' "${FRONTEND_IMAGE}"
  printf '  "frontend_digest": "%s",\n' "${FRONTEND_DIGEST}"
  printf '  "frontend_ref": "%s@%s"\n' "${FRONTEND_IMAGE}" "${FRONTEND_DIGEST}"
  printf '}\n'
} > "$OUTPUT"

echo "Wrote ${OUTPUT} (${TAG}: backend ${BACKEND_DIGEST}, frontend ${FRONTEND_DIGEST})"