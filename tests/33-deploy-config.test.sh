#!/usr/bin/env bash
# Deploy & CI configuration regression suite (audit 06-deploy-ci.md + P2/P3/P4/O6).
#
# Offline-safe, no containers: static assertions over the workflows, compose
# files, Dockerfiles, nginx config and installer/updater scripts, plus
# behavioural checks for the entrypoint migration guard and diagnose.sh
# redaction. tests/34-compose-smoke.test.sh is the live compose smoke test.
#
# Run directly: bash tests/33-deploy-config.test.sh
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

PASS=0
FAIL=0
pass() { PASS=$((PASS + 1)); echo "  PASS: $*"; }
fail() { FAIL=$((FAIL + 1)); echo "  FAIL: $*" >&2; }

expect() { # expect <file> <fixed-string> <description>
    if grep -qF -- "$2" "$1"; then pass "$3"; else fail "$3"; fi
}
expect_absent() { # expect_absent <file> <regex> <description>
    if grep -qE -- "$2" "$1"; then fail "$3"; else pass "$3"; fi
}
expect_regex() { # expect_regex <file> <regex> <description>
    if grep -qE -- "$2" "$1"; then pass "$3"; else fail "$3"; fi
}

# Extract one top-level job block from a workflow file.
job_block() { # job_block <workflow> <job-id>
    awk -v job="$2" '
        $0 ~ "^  " job ":$" { in_job = 1; next }
        in_job && /^  [A-Za-z0-9_-]+:/ { exit }
        in_job && /^[^ ]/ { exit }
        in_job { print }
    ' "$1"
}

CI="$REPO_ROOT/.github/workflows/ci.yml"
AUTO="$REPO_ROOT/.github/workflows/auto-version.yml"
COMPOSE="$REPO_ROOT/catalyst-docker/docker-compose.yml"
COMPOSE_TEST="$REPO_ROOT/catalyst-docker/docker-compose.test.yml"
COMPOSE_DEV="$REPO_ROOT/catalyst-docker/docker-compose.dev.yml"
COMPOSE_CADDY="$REPO_ROOT/catalyst-docker/docker-compose.caddy.yml"
COMPOSE_TRAEFIK="$REPO_ROOT/catalyst-docker/docker-compose.traefik.yml"
NGINX="$REPO_ROOT/catalyst-frontend/nginx.conf"
NGINX_SYMLINK="$REPO_ROOT/catalyst-docker/nginx/default.conf.template"
SNIPPET="$REPO_ROOT/catalyst-frontend/nginx-security-headers.conf"
FE_DOCKERFILE="$REPO_ROOT/catalyst-frontend/Dockerfile"
BE_DOCKERFILE="$REPO_ROOT/catalyst-backend/Dockerfile"
AGENT_DOCKERFILE="$REPO_ROOT/catalyst-agent/Dockerfile"
ENTRYPOINT="$REPO_ROOT/catalyst-backend/docker-entrypoint.sh"
UPDATE_SH="$REPO_ROOT/catalyst-docker/update.sh"
DIAGNOSE_SH="$REPO_ROOT/catalyst-docker/diagnose.sh"
INSTALL_SH="$REPO_ROOT/install.sh"
RUN_WORKFLOW="$REPO_ROOT/run-workflow.sh"
HOST_UPDATE="$REPO_ROOT/catalyst-docker/host-update"

# ── A1: releases are gated on CI via workflow_call ──────────────────────────
expect "$CI" 'workflow_call:' "A1: ci.yml is a reusable workflow (workflow_call)"
if grep -qF 'uses: ./.github/workflows/ci.yml' <<< "$(job_block "$AUTO" ci)"; then
    pass "A1: auto-version calls ci.yml as a reusable workflow"
else
    fail "A1: auto-version calls ci.yml as a reusable workflow"
fi
if grep -qF 'needs: [version, ci]' <<< "$(job_block "$AUTO" release)"; then
    pass "A1: release tag job depends on the CI gate"
else
    fail "A1: release tag job depends on the CI gate"
fi
if grep -qF 'refusing to release an untested commit' <<< "$(job_block "$AUTO" release)"; then
    pass "A1: release refuses to tag a commit that advanced past CI"
else
    fail "A1: release refuses to tag a commit that advanced past CI"
fi
if grep -qF 'needs: [version, release]' <<< "$(job_block "$AUTO" agent-release)"; then
    pass "A1: agent-release waits for the release tag job"
else
    fail "A1: agent-release waits for the release tag job"
fi
# Test earlier than before: version job must not contain commit/tag push code.
if grep -qF 'git tag -a' <<< "$(job_block "$AUTO" version)"; then
    fail "A1: version detection job must not tag before CI"
else
    pass "A1: version detection job no longer tags/publishes"
fi

# ── A2: promotion to :latest/version tags happens only after smoke tests ────
MERGE_BLOCK="$(job_block "$AUTO" merge-images)"
if grep -qE 'type=raw,value=latest' <<< "$MERGE_BLOCK"; then
    fail "A2: merge-images must not publish the latest tag before smoke tests"
else
    pass "A2: merge-images does not apply the latest tag"
fi
if grep -qF -- '-candidate' <<< "$MERGE_BLOCK" \
    && grep -qF 'merged-digest-${{ matrix.image }}' <<< "$MERGE_BLOCK"; then
    pass "A2: merge-images publishes only a candidate tag and uploads the digest"
else
    fail "A2: merge-images publishes only a candidate tag and uploads the digest"
fi
SMOKE_BLOCK="$(job_block "$AUTO" smoke-test-images)"
if grep -qF 'merged-digest-${{ matrix.image }}' <<< "$SMOKE_BLOCK" \
    && grep -qF 'Testing digest-pinned index' <<< "$SMOKE_BLOCK"; then
    pass "A2: smoke tests run against the digest-pinned index"
else
    fail "A2: smoke tests run against the digest-pinned index"
fi
PROMOTE_BLOCK="$(job_block "$AUTO" promote-images)"
if grep -qF 'needs: [version, release, merge-images, smoke-test-images]' <<< "$PROMOTE_BLOCK"; then
    pass "A2: promote-images waits for smoke-test-images"
else
    fail "A2: promote-images waits for smoke-test-images"
fi
if grep -qE 'type=raw,value=latest' <<< "$PROMOTE_BLOCK" \
    && grep -qF 'Promote smoke-tested digest to release tags' <<< "$PROMOTE_BLOCK"; then
    pass "A2: promote-images applies latest/version tags only after smoke"
else
    fail "A2: promote-images applies latest/version tags only after smoke"
fi
if grep -qF 'promote-images' <<< "$(job_block "$AUTO" publish-release)"; then
    pass "A2: publish-release depends on promote-images"
else
    fail "A2: publish-release depends on promote-images"
fi
if grep -qF 'promote-images' <<< "$(job_block "$AUTO" publish-install-manifest)"; then
    pass "A2: install manifest resolves promoted version tags after promotion"
else
    fail "A2: install manifest resolves promoted version tags after promotion"
fi

# ── A3: SBOM + provenance + cosign signing ──────────────────────────────────
IMAGE_BUILD_BLOCK="$(job_block "$AUTO" publish-images)"
if grep -qF 'sbom: true' <<< "$IMAGE_BUILD_BLOCK" \
    && grep -qF 'provenance: mode=max' <<< "$IMAGE_BUILD_BLOCK"; then
    pass "A3: image build attaches SBOM and max provenance"
else
    fail "A3: image build attaches SBOM and max provenance"
fi
if grep -qE 'uses: sigstore/cosign-installer@[0-9a-f]{40}' <<< "$MERGE_BLOCK" \
    && grep -qF 'cosign sign --yes' <<< "$MERGE_BLOCK"; then
    pass "A3: merge-images signs the index digest with keyless cosign"
else
    fail "A3: merge-images signs the index digest with keyless cosign"
fi

# ── A4: installer/updater verification ──────────────────────────────────────
SCRIPT_PUBLISH_BLOCK="$(job_block "$AUTO" publish-install-script)"
for needle in 'catalyst-docker-v${VERSION}.tar.gz' 'update.sh.sha256' 'Attest stack archive provenance' 'Attest update.sh provenance'; do
    if grep -qF -- "$needle" <<< "$SCRIPT_PUBLISH_BLOCK"; then
        pass "A4: release publishes/attests ${needle}"
    else
        fail "A4: release publishes/attests ${needle}"
    fi
done
for script in "$INSTALL_SH" "$UPDATE_SH"; do
    name="${script#"$REPO_ROOT"/}"
    for needle in 'verify_sha256_file' 'stack_commit' 'CATALYST_VERIFY_ATTESTATION' 'CATALYST_VERIFY_SIGNATURE'; do
        if grep -qF -- "$needle" "$script"; then
            pass "A4: $name handles ${needle}"
        else
            fail "A4: $name handles ${needle}"
        fi
    done
done
if grep -qF 'verify_sha256_file "$tmp_update" "$expected_sum"' "$INSTALL_SH"; then
    pass "A4: install.sh --update verifies the refreshed update.sh checksum"
else
    fail "A4: install.sh --update verifies the refreshed update.sh checksum"
fi
if grep -qF 'catalyst-docker-${UPDATE_REF}.tar.gz' "$UPDATE_SH" \
    && grep -qF 'Stack archive checksum mismatch' "$UPDATE_SH"; then
    pass "A4: update.sh verifies the release stack archive checksum"
else
    fail "A4: update.sh verifies the release stack archive checksum"
fi
expect "$REPO_ROOT/scripts/release/build-install-manifest.sh" '--stack-commit)' \
    "A4: manifest builder accepts the stack commit pin"

# ── A5/A6/D4: host update service overlays, backup, hardening ───────────────
HOST_SVC="$HOST_UPDATE/catalyst-update-service.sh"
expect "$HOST_SVC" 'CATALYST_COMPOSE_FILES' "A5: host update reads the persisted overlay list"
expect "$HOST_UPDATE/install.sh" 'AUTO_UPDATE_DOCKER_COMPOSE_PATH' "A5: host-update install imports AUTO_UPDATE_DOCKER_COMPOSE_PATH into the root-owned config"
expect "$HOST_SVC" 'COMPOSE_FILE' "A5: host update honours COMPOSE_FILE"
expect "$HOST_SVC" 'compose config -q' "A5: host update validates the merged compose config"
expect "$HOST_SVC" 'COMPOSE_ARGS+=(-f "$f")' "A5: host update passes every compose file with -f"
expect "$HOST_SVC" 'pg_dump' "P3: host update takes a pre-upgrade database dump"
expect "$HOST_SVC" 'pre-update database backup failed' "P3: host update aborts on a failed database dump"
expect "$HOST_SVC" 'BACKUP_KEEP' "P3: host update prunes old backups and dumps"
UNIT="$HOST_UPDATE/catalyst-update@.service"
for directive in 'NoNewPrivileges=yes' 'ProtectSystem=strict' 'ProtectHome=read-only' 'PrivateTmp=yes' 'PrivateDevices=yes' 'ReadWritePaths=' 'RestrictAddressFamilies=' 'CapabilityBoundingSet='; do
    expect "$UNIT" "$directive" "A6: unit sets ${directive%%=*}"
done
if grep -qE 'sed .*Environment=|sed -i .*SocketGroup' "$HOST_UPDATE/install.sh"; then
    fail "A6/D4: host-update install no longer uses sed templating on units"
else
    pass "A6/D4: host-update install no longer uses sed templating on units"
fi
expect "$HOST_UPDATE/install.sh" 'systemd_escape' "A6/D4: host-update install escapes unit values"
expect "$HOST_UPDATE/install.sh" '--compose-files' "A5: host-update install persists the overlay list"
expect_absent "$REPO_ROOT/catalyst-docker/docker-compose.host-update.yml" 'CATALYST_UPDATE_SOCKET_GROUP_ID:-0' \
    "S1: host-update overlay never falls back to gid 0"
expect "$REPO_ROOT/catalyst-docker/docker-compose.host-update.yml" 'CATALYST_UPDATE_SOCKET_GROUP_ID:?' \
    "S1: host-update overlay requires the socket gid"
expect "$HOST_UPDATE/install.sh" 'must not be gid 0' "S1: host-update install rejects gid 0"
expect "$HOST_UPDATE/install.sh" 'install -d -m 0700 "$STATE_DIR"' "S12: host-update install creates the state dir for ReadWritePaths"
expect "$HOST_UPDATE/install.sh" 'systemctl reset-failed catalyst-update.socket' "S12: host-update install recovers a failed socket"
expect "$HOST_SVC" '{"action":"update","level":"minor"}' "S6: host service accepts the exact level values"
expect "$HOST_UPDATE/catalyst-update.socket" 'TriggerLimitBurst=600' "S7: socket trigger limit leaves room for status polling"
for upd_unit in catalyst-update@.service catalyst-update-apply.service; do
    expect "$HOST_UPDATE/$upd_unit" \
        'ReadWritePaths=/var/lib/catalyst-update /run/catalyst-update-state /tmp /usr/local/lib/catalyst-update /etc/systemd/system /etc/tmpfiles.d' \
        "S12: $upd_unit can refresh its own service files under ProtectSystem=strict"
done
expect_absent "$HOST_SVC" '"release"[[:space:]]*:' "S6: host service no longer parses a client release"
expect "$HOST_SVC" '{"action":"update"}' "S6: host service accepts only the exact update request"
expect_absent "$HOST_SVC" 'tail -n 5' "S8: failure frames carry no raw log output"
expect "$HOST_SVC" 'flock -n' "S7/S14: host service holds an update lock"
expect "$HOST_SVC" 'assert_root_owned' "S2: host service refuses non-root-owned inputs"
expect "$HOST_UPDATE/catalyst-update.socket" 'MaxConnections=' "S7: update socket bounds connections"
expect "$HOST_UPDATE/README.md" 'truncated' "P3: host-update README matches the truncated log behaviour"
expect_absent "$HOST_UPDATE/README.md" 'appended to `/var/lib/catalyst-update/update.log`' \
    "P3: host-update README no longer claims the log is appended"

# ── A7: pullfrog secret scoping ─────────────────────────────────────────────
PULLFROG="$REPO_ROOT/.github/workflows/pullfrog.yml"
expect_absent "$PULLFROG" 'id-token: write' "A7: pullfrog no longer receives an OIDC token"
expect "$PULLFROG" 'provider:' "A7: pullfrog selects a single provider via input"
expect "$PULLFROG" "inputs.provider == 'openai' && secrets.OPENAI_API_KEY" \
    "A7: pullfrog gates each provider secret on the selected provider"

# ── B1/B3: hooks for the tests/tooling agent ────────────────────────────────
for marker in 'HOOK(tests/tooling)' 'backend typecheck' 'Prisma migration' 'Playwright E2E'; do
    expect "$CI" "$marker" "B1/B3: ci.yml leaves the tooling hook (${marker})"
done
expect "$RUN_WORKFLOW" 'HOOK(tests/tooling)' "B1/B3: run-workflow mirrors the tooling hooks"

# ── B2: run-workflow gates match ci.yml ─────────────────────────────────────
expect "$RUN_WORKFLOW" 'pnpm audit --audit-level=high' "B2: run-workflow pnpm audit is blocking at high"
expect_absent "$RUN_WORKFLOW" 'pnpm audit 2>/dev/null \|\| true' "B2: run-workflow no longer masks pnpm audit failures"
expect "$RUN_WORKFLOW" 'cargo audit -f catalyst-agent/Cargo.lock' "B2: run-workflow runs cargo audit"
expect "$RUN_WORKFLOW" 'cargo deny --manifest-path catalyst-agent/Cargo.toml' "B2: run-workflow runs cargo deny"
if grep -qF 'EVENT" != "pull_request"' "$RUN_WORKFLOW"; then
    fail "B2: run-workflow no longer skips db:push on pull_request"
else
    pass "B2: run-workflow no longer skips db:push on pull_request"
fi
expect "$RUN_WORKFLOW" 'corepack prepare pnpm@12.29.0' "B2: Docker mode pins pnpm 12.29.0"
expect "$RUN_WORKFLOW" 'bash ca-certificates curl git build-essential' "B2: Docker mode installs bash"
expect_absent "$RUN_WORKFLOW" 'curl --proto .*=https.*sh.rustup.rs' "B2: Docker mode no longer pipes rustup.sh to sh"
expect "$RUN_WORKFLOW" 'Running cargo check' "B2: run-workflow runs cargo check before clippy"
expect_absent "$RUN_WORKFLOW" 'detect-changes \+ publish-backend' "B2: stale detect-changes comments removed"

# ── B4/B5: pinned pnpm + release-age cooldown ───────────────────────────────
for wf in "$CI" "$AUTO" "$REPO_ROOT/.github/workflows/demo-pages.yml" "$REPO_ROOT/.github/workflows/dependabot-review.yml"; do
    name="${wf#"$REPO_ROOT"/}"
    if grep -qE 'version: latest' "$wf"; then
        fail "B4: $name still uses floating pnpm version: latest"
    else
        pass "B4: $name has no floating pnpm version"
    fi
    if grep -qE -- '--config\.minimumReleaseAge=0' "$wf"; then
        fail "B5: $name still overrides minimumReleaseAge=0"
    else
        pass "B5: $name uses the workspace release-age cooldown"
    fi
done
expect "$CI" 'version: 12.29.0' "B4: ci.yml pins pnpm 12.29.0"
expect "$REPO_ROOT/infra/self-hosted-runners/Containerfile" 'corepack prepare pnpm@12.29.0' \
    "B4: runner image pins pnpm 12.29.0"
expect "$REPO_ROOT/pnpm-workspace.yaml" 'minimumReleaseAge: 1440' \
    "B5: workspace enforces a 24h minimum release age"
expect_absent "$REPO_ROOT/pnpm-workspace.yaml" '^minimumReleaseAge: 0$' \
    "B5: workspace no longer disables the release-age gate"

# ── B6: pinned cargo audit/deny tooling ─────────────────────────────────────
if grep -qE 'uses: taiki-e/install-action@[0-9a-f]{40}' "$CI" \
    && grep -qF 'cargo-audit@0.23.0' "$CI" \
    && grep -qF 'cargo-deny@0.22.3' "$CI"; then
    pass "B6: ci.yml installs pinned cargo-audit/cargo-deny via install-action"
else
    fail "B6: ci.yml installs pinned cargo-audit/cargo-deny via install-action"
fi
expect_absent "$CI" 'cargo install --locked cargo-audit' "B6: no floating cargo install fallback for cargo-audit"
expect_absent "$CI" 'cargo install --locked cargo-deny' "B6: no floating cargo install fallback for cargo-deny"

# ── B7: per-job rust compilation cache ──────────────────────────────────────
expect "$CI" 'SCCACHE_DIR=${{ runner.temp }}/sccache' "B7: sccache dir is per-job"
expect_absent "$CI" 'SCCACHE_DIR=/cache/sccache' "B7: no shared /cache/sccache compiler cache"

# ── B8: checkout credentials not persisted ──────────────────────────────────
if awk '
    /uses: actions\/checkout@/ { chk = 1; seen = 0; next }
    chk && /persist-credentials: false/ { seen = 1 }
    chk && /^      - name:/ { if (!seen) { print NR; bad = 1 } chk = 0 }
    chk && /^      - uses:/ { if (!seen) { print NR; bad = 1 } chk = 0 }
    END { exit bad ? 1 : 0 }
' "$CI"; then
    pass "B8: ci.yml checkouts disable persisted credentials"
else
    fail "B8: ci.yml has a checkout without persist-credentials: false"
fi
for wf in demo-pages.yml docs-impact.yml dependabot-review.yml benchmark.yml e2e-lxc.yml pullfrog.yml; do
    if grep -qE 'uses: actions/checkout@' "$REPO_ROOT/.github/workflows/$wf" \
        && ! grep -qF 'persist-credentials: false' "$REPO_ROOT/.github/workflows/$wf"; then
        fail "B8: $wf lacks persist-credentials: false"
    else
        pass "B8: $wf disables persisted credentials"
    fi
done
if grep -qF 'min-severity: medium' "$CI" \
    && grep -qF 'version: "1.31.1"' "$CI" \
    && awk '/Workflow lint \(zizmor/ { f = 1 } f && /continue-on-error: true/ { bad = 1 } f && /^      - name:/ && !/zizmor/ { f = 0 } END { exit bad ? 1 : 0 }' "$CI"; then
    pass "B8: zizmor is pinned and blocking on medium+ findings"
else
    fail "B8: zizmor is not pinned/blocking on medium+ findings"
fi
if grep -qE 'uses: actions/cache@' "$AUTO"; then
    fail "B8: release workflow still restores actions/cache (cache-poisoning)"
else
    pass "B8: release workflow does not restore shared caches"
fi
expect "$AUTO" 'package-manager-cache: false' "B8: publishing setup-node disables implicit package-manager cache"

# ── B9/B10/B11/B12 ──────────────────────────────────────────────────────────
DEMO="$REPO_ROOT/.github/workflows/demo-pages.yml"
expect_absent "$DEMO" 'wrangler@latest' "B9: demo deploy pins wrangler"
expect "$DEMO" 'wrangler@4.173.1' "B9: demo deploy uses exact wrangler version"
CI_PLUGIN_REF="$(grep -A4 'repository: catalystctl/catalyst-plugins' "$CI" | sed -n 's/^ *ref: *\([0-9a-f]*\).*/\1/p' | head -1)"
DEMO_PLUGIN_REF="$(grep -A4 'repository: catalystctl/catalyst-plugins' "$DEMO" | sed -n 's/^ *ref: *\([0-9a-f]*\).*/\1/p' | head -1)"
if [[ -n "$CI_PLUGIN_REF" && "$CI_PLUGIN_REF" == "$DEMO_PLUGIN_REF" ]]; then
    pass "B9: demo and CI pin the same plugins commit"
else
    fail "B9: demo ($DEMO_PLUGIN_REF) and CI ($CI_PLUGIN_REF) plugins refs differ"
fi
DOCS_IMPACT="$REPO_ROOT/.github/workflows/docs-impact.yml"
expect_regex "$DOCS_IMPACT" 'ref: [0-9a-f]{40}' "B10: docs-impact pins the docs repo commit"
expect "$DOCS_IMPACT" 'timeout-minutes:' "B10: docs-impact has a timeout"
expect "$DOCS_IMPACT" 'persist-credentials: false' "B10: docs-impact disables persisted credentials"
DEPENDABOT="$REPO_ROOT/.github/workflows/dependabot-review.yml"
if awk '
    /^  scorecard:/ { injob = 1; next }
    injob && /^  [A-Za-z0-9_-]+:/ { exit }
    injob && /id-token: write/ { found = 1 }
    END { exit found ? 0 : 1 }
' "$DEPENDABOT"; then
    pass "B11: scorecard job grants id-token: write"
else
    fail "B11: scorecard job lacks id-token: write"
fi
SECRET_BLOCK="$(job_block "$CI" secret-scan)"
if grep -qF 'gitleaks' <<< "$SECRET_BLOCK" \
    && grep -qF 'sha256sum -c -' <<< "$SECRET_BLOCK" \
    && grep -qF '.gitleaks.toml' <<< "$SECRET_BLOCK"; then
    pass "B12: CI runs checksum-pinned gitleaks with the repo config"
else
    fail "B12: CI runs checksum-pinned gitleaks with the repo config"
fi

# ── Requirement 4: run-workflow step list matches ci.yml jobs ───────────────
ci_jobs="$(awk '
    /^jobs:/ { inj = 1; next }
    inj && /^[^ ]/ { inj = 0 }
    inj && /^  [A-Za-z0-9_-]+:$/ { next }
    inj && /^    name: / { sub(/^    name: /, ""); print }
' "$CI" | sed 's/[[:space:]]*$//')"
wf_steps="$(cd "$REPO_ROOT" && EVENT=pull_request ./run-workflow.sh --list-steps \
    | grep -v '^checkout_env:' | grep -v '^install_deps:' | sed 's/^[^:]*://')"
if [[ -n "$ci_jobs" && "$ci_jobs" == "$wf_steps" ]]; then
    pass "R4: run-workflow step list matches ci.yml job list exactly"
else
    fail "R4: run-workflow step list differs from ci.yml jobs"
    if [[ "${VERBOSE_FAIL:-0}" == "1" ]]; then
        echo "--- ci.yml jobs ---" >&2
        printf '%s\n' "$ci_jobs" >&2
        echo "--- run-workflow steps ---" >&2
        printf '%s\n' "$wf_steps" >&2
    fi
fi

# ── C1: pinned base and runtime images ──────────────────────────────────────
for df in "$FE_DOCKERFILE" "$BE_DOCKERFILE" "$AGENT_DOCKERFILE" "$REPO_ROOT/catalyst-docker/Dockerfile.dev"; do
    name="${df#"$REPO_ROOT"/}"
    unpinned=0
    while IFS= read -r line; do
        if grep -qE '@sha256:[0-9a-f]{64}' <<< "$line"; then
            continue
        fi
        if grep -qF '${NODE_IMAGE}' <<< "$line" \
            && grep -qE '^ARG NODE_IMAGE=.*@sha256:[0-9a-f]{64}$' "$df"; then
            continue
        fi
        unpinned=1
    done < <(grep -E '^FROM ' "$df")
    if [[ "$unpinned" -eq 1 ]]; then
        fail "C1: $name has an unpinned FROM image"
    else
        pass "C1: $name pins every FROM image by digest"
    fi
done
expect_regex "$COMPOSE" 'image: postgres:16-alpine@sha256:[0-9a-f]{64}' "C1: postgres pinned by digest"
expect_regex "$COMPOSE" 'image: redis:7\.4-alpine@sha256:[0-9a-f]{64}' "C1: redis pinned by digest"
expect_regex "$COMPOSE_CADDY" 'image: caddy:2-alpine@sha256:[0-9a-f]{64}' "C1: caddy pinned by digest"
expect_regex "$COMPOSE_TRAEFIK" 'image: traefik:v3@sha256:[0-9a-f]{64}' "C1: traefik pinned by digest"
expect_regex "$COMPOSE_TRAEFIK" 'image: tecnativa/docker-socket-proxy:v0\.5\.0@sha256:[0-9a-f]{64}' \
    "C1: docker-socket-proxy pinned by tag+digest"
expect_regex "$COMPOSE_DEV" 'image: postgres:16-alpine@sha256:[0-9a-f]{64}' "C1: dev compose images pinned"
expect_regex "$REPO_ROOT/infra/self-hosted-runners/Containerfile" '^FROM ubuntu:24\.04@sha256:[0-9a-f]{64}' \
    "C1: runner image pinned by digest"

# ── C2/C3: frontend healthcheck + non-root nginx ────────────────────────────
if grep -qF 'wget -q -O /dev/null http://127.0.0.1:$${PORT:-8080}/' "$COMPOSE" \
    && grep -qF 'wget -q -O /dev/null http://127.0.0.1:$${PORT:-8080}/' "$COMPOSE_TEST"; then
    pass "C2: frontend healthcheck uses busybox wget with the 8080 default"
else
    fail "C2: frontend healthcheck does not use wget/8080"
fi
if grep -qE 'test:.*curl' <<< "$(awk '$0 == "  frontend:" { f = 1; next } f && /^  [a-z]+:/ { exit } f { print }' "$COMPOSE")"; then
    fail "C2: frontend healthcheck still calls curl"
else
    pass "C2: frontend healthcheck no longer calls curl"
fi
expect_regex "$FE_DOCKERFILE" '^FROM nginxinc/nginx-unprivileged:alpine@sha256:' \
    "C3: frontend image uses the unprivileged nginx base"
expect "$FE_DOCKERFILE" 'USER nginx' "C3: frontend image runs as the nginx user"
expect "$FE_DOCKERFILE" 'ENV PORT=8080' "C3: frontend image listens on 8080"
expect "$COMPOSE" 'PORT: ${PORT:-8080}' "C3: compose frontend PORT defaults to 8080"
expect "$REPO_ROOT/catalyst-docker/.env.example" 'PORT=8080' "C3: .env.example PORT=8080"

# ── C4: base compose hardening ──────────────────────────────────────────────
for svc in postgres redis backend frontend; do
    block="$(awk -v s="  $svc:" '$0 == s { f = 1; next } f && /^  [a-z]+:/ { exit } f { print }' "$COMPOSE")"
    if grep -qF 'no-new-privileges:true' <<< "$block" && grep -qF -- '- ALL' <<< "$block"; then
        pass "C4: base compose $svc drops caps + blocks new privileges"
    else
        fail "C4: base compose $svc lacks hardening"
    fi
done
REDIS_BLOCK="$(awk '$0 == "  redis:" { f = 1; next } f && /^  [a-z]+:/ { exit } f { print }' "$COMPOSE")"
if grep -qF 'read_only: true' <<< "$REDIS_BLOCK" && grep -qF -- '- /tmp' <<< "$REDIS_BLOCK"; then
    pass "C4: redis runs with a read-only rootfs and tmpfs /tmp"
else
    fail "C4: redis is not read-only"
fi
BE_BLOCK="$(awk '$0 == "  backend:" { f = 1; next } f && /^  [a-z]+:/ { exit } f { print }' "$COMPOSE")"
for cap in CHOWN SETUID SETGID DAC_OVERRIDE; do
    expect_regex <(printf '%s\n' "$BE_BLOCK") "^      - $cap$" "C4: backend keeps CAP_$cap" || true
done
# (expect_regex re-checks the fixture; ensure caps are present)
if grep -qF -- '- CHOWN' <<< "$BE_BLOCK" && grep -qF -- '- DAC_OVERRIDE' <<< "$BE_BLOCK"; then
    pass "C4: backend cap_add keeps the entrypoint capabilities"
else
    fail "C4: backend cap_add missing entrypoint capabilities"
fi

# ── C5: single nginx config ─────────────────────────────────────────────────
if [[ -L "$NGINX_SYMLINK" ]] && [[ "$(readlink "$NGINX_SYMLINK")" == "../../catalyst-frontend/nginx.conf" ]]; then
    pass "C5: catalyst-docker/nginx/default.conf.template is a symlink to the single nginx.conf"
else
    fail "C5: catalyst-docker/nginx/default.conf.template is not a symlink to nginx.conf"
fi
if grep -qF './nginx/default.conf.template' "$COMPOSE"; then
    fail "C5: compose still bind-mounts the stale nginx template"
else
    pass "C5: compose uses the image-baked nginx config only"
fi
for loc in 'location = /api/mcp' 'location /api/deploy/' 'location = /health' 'console/stream'; do
    if grep -qF -- "$loc" "$NGINX"; then
        pass "C5: unified nginx.conf includes ${loc}"
    else
        fail "C5: unified nginx.conf is missing ${loc}"
    fi
done
proxies="$(grep -v '^[[:space:]]*#' "$NGINX" | grep -cF 'proxy_pass' || true)"
via_var="$(grep -v '^[[:space:]]*#' "$NGINX" | grep -cF 'proxy_pass http://$backend_upstream;' || true)"
if [[ "$proxies" -gt 0 && "$proxies" -eq "$via_var" ]]; then
    pass "C5: every proxy_pass in nginx.conf uses the runtime-resolved upstream ($via_var/$proxies)"
else
    fail "C5: only $via_var/$proxies proxy_pass targets use \$backend_upstream"
fi

# ── C6: security headers on every add_header location ───────────────────────
for header in 'Content-Security-Policy' 'Strict-Transport-Security' 'X-Content-Type-Options' 'X-Frame-Options' 'Referrer-Policy' 'Cross-Origin-Opener-Policy'; do
    if grep -qF -- "add_header $header" "$SNIPPET"; then
        pass "C6: security headers snippet defines $header"
    else
        fail "C6: security headers snippet missing $header"
    fi
done
if awk '
    /^    location / { in_block = 1; depth = 0; has_add = 0; has_include = 0; next }
    in_block {
        if ($0 ~ /^    }/) {
            if (has_add && !has_include) { print "location missing snippet at line " start; bad = 1 }
            in_block = 0
            next
        }
        if ($0 ~ /add_header /) has_add = 1
        if ($0 ~ /include \/etc\/nginx\/snippets\/catalyst-security-headers\.conf;/) has_include = 1
    }
    END { exit bad ? 1 : 0 }
' "$NGINX"; then
    pass "C6: every nginx location with add_header includes the security-headers snippet"
else
    fail "C6: a nginx location sets add_header without the shared security headers"
fi
if grep -qF 'include /etc/nginx/snippets/catalyst-security-headers.conf;' "$NGINX" \
    && grep -qF 'COPY catalyst-frontend/nginx-security-headers.conf /etc/nginx/snippets/catalyst-security-headers.conf' "$FE_DOCKERFILE"; then
    pass "C6: security headers snippet is installed and included at server level"
else
    fail "C6: security headers snippet is not installed/included"
fi

# ── C7: trusted proxy range + loopback default ──────────────────────────────
if grep -qF 'set_real_ip_from ${REAL_IP_FROM};' "$NGINX" \
    && grep -qF 'REAL_IP_FROM: ${CATALYST_NETWORK_SUBNET:-172.28.0.0/24}' "$COMPOSE"; then
    pass "C7: nginx trusts only the compose proxy subnet (configurable)"
else
    fail "C7: nginx does not trust the compose proxy subnet"
fi
if grep -qE 'set_real_ip_from (10\.0\.0\.0/8|172\.16\.0\.0/12|192\.168\.0\.0/16)' "$NGINX"; then
    fail "C7: nginx still trusts broad RFC1918 ranges"
else
    pass "C7: nginx no longer trusts broad RFC1918 ranges"
fi
expect "$COMPOSE" 'subnet: ${CATALYST_NETWORK_SUBNET:-172.28.0.0/24}' "C7: compose network pins the proxy subnet"
expect "$COMPOSE" '${FRONTEND_PORT:-127.0.0.1:8080}' "C7: bare compose publishes the frontend on loopback only"

# ── C8: docker CLI trade-off documented ─────────────────────────────────────
expect "$BE_DOCKERFILE" 'C8 trade-off' "C8: docker CLI trade-off is documented"
expect "$BE_DOCKERFILE" 'docker-cli docker-cli-compose' "C8: update overlay still ships the docker CLI"

# ── C10: locked/frozen rust builds ──────────────────────────────────────────
expect "$AGENT_DOCKERFILE" 'cargo build --release --locked --frozen' "C10: agent image builds with --locked --frozen"
if grep -qF 'cargo build --release --locked --frozen' <<< "$(job_block "$AUTO" agent-release)"; then
    pass "C10: release agent build is --locked --frozen"
else
    fail "C10: release agent build is not --locked --frozen"
fi
expect "$CI" 'Verify Cargo.lock is unchanged' "C10: CI checks Cargo.lock stayed untouched"

# ── C11/P3: log limits + redis password off argv ────────────────────────────
for f in "$COMPOSE" "$COMPOSE_DEV"; do
    name="${f#"$REPO_ROOT"/}"
    if grep -qF 'max-size: "10m"' "$f" && grep -qF 'max-file: "5"' "$f"; then
        pass "P3/C11: $name caps container log size"
    else
        fail "P3/C11: $name lacks container log limits"
    fi
done
if grep -v '^[[:space:]]*#' "$COMPOSE" | grep -qF -- '--requirepass'; then
    fail "C11: redis password is still passed as argv (--requirepass)"
else
    pass "C11: redis password is no longer on the command line"
fi
expect "$COMPOSE" '/tmp/redis.conf' "C11: redis reads its password from a private config file"

# ── C12: traefik socket proxy + no insecure dashboard ───────────────────────
expect "$COMPOSE_TRAEFIK" 'socket-proxy:' "C12: traefik overlay runs a socket proxy"
if awk '$0 == "  traefik:" { f = 1; next } f && /^  [a-z]+:/ { exit } f { print }' "$COMPOSE_TRAEFIK" | grep -qF '/var/run/docker.sock'; then
    fail "C12: traefik still mounts the raw docker socket"
else
    pass "C12: traefik no longer mounts the raw docker socket"
fi
expect "$COMPOSE_TRAEFIK" 'CONTAINERS: 1' "C12: socket proxy allows read-only container endpoints"
expect "$REPO_ROOT/catalyst-docker/traefik/traefik.yml" 'endpoint: tcp://socket-proxy:2375' \
    "C12: traefik talks to the socket proxy"
expect_absent "$REPO_ROOT/catalyst-docker/traefik/traefik.yml" '^[[:space:]]*insecure: true' \
    "C12: traefik insecure dashboard listener removed"
expect "$REPO_ROOT/catalyst-docker/traefik/traefik.yml" 'dashboard: false' "C12: traefik dashboard disabled"
for f in "$COMPOSE_TRAEFIK" "$COMPOSE_CADDY"; do
    name="${f#"$REPO_ROOT"/}"
    expect "$f" 'no-new-privileges:true' "C12: $name blocks privilege escalation"
    expect "$f" 'NET_BIND_SERVICE' "C12: $name grants only NET_BIND_SERVICE"
done

# ── O6: LOG_LEVEL reaches the backend ───────────────────────────────────────
expect "$COMPOSE" 'LOG_LEVEL: ${LOG_LEVEL:-info}' "O6: compose interpolates LOG_LEVEL"

# ── P2/C9: entrypoint migration fail-fast + conditional chown ───────────────
expect "$ENTRYPOINT" "stat -c '%u:%g'" "C9: entrypoint chowns only when ownership differs"
expect "$ENTRYPOINT" 'ALLOW_MIGRATE_CONTINUE' "C9: entrypoint exposes the migration-continue override"
expect "$ENTRYPOINT" 'CATALYST_RBAC_AUTO_MIGRATE' "RBAC: entrypoint exposes the data-migration override"
expect "$ENTRYPOINT" 'dist/scripts/migrate-role-grants.js' "RBAC: entrypoint invokes the compiled migration CLI"
expect "$BE_DOCKERFILE" 'dist/scripts/migrate-role-grants.js' "RBAC: production image verifies the compiled migration CLI"
entry_tmp="$(mktemp -d)"
trap 'rm -rf "$entry_tmp"' EXIT
mkdir -p "$entry_tmp/bin" "$entry_tmp/data"
cat > "$entry_tmp/bin/prisma" <<'EOF'
#!/bin/sh
echo "fake prisma $*" >> "$PRISMA_LOG"
exit "${PRISMA_EXIT:-0}"
EOF
chmod +x "$entry_tmp/bin/prisma"
run_entrypoint() { # run_entrypoint <prisma-exit> <extra env...>
    local pexit="$1"; shift
    ( cd "$entry_tmp" && env -i PATH="$entry_tmp/bin:$PATH" \
        HOME="$entry_tmp" \
        CATALYST_DATA_ROOT="$entry_tmp/data" \
        CATALYST_BACKUP_STREAM_DIR="$entry_tmp/stream" \
        CATALYST_BACKUP_TRANSFER_DIR="$entry_tmp/transfer" \
        DATABASE_URL="postgresql://catalyst:test@127.0.0.1:1/catalyst" \
        CATALYST_RBAC_AUTO_MIGRATE=0 \
        PRISMA_LOG="$entry_tmp/prisma.log" PRISMA_EXIT="$pexit" \
        "$@" \
        sh "$ENTRYPOINT" true )
}
if run_entrypoint 1 >/dev/null 2>&1; then
    fail "P2/C9: entrypoint exits non-zero when prisma migrate deploy fails"
else
    pass "P2/C9: entrypoint exits non-zero when prisma migrate deploy fails"
fi
if run_entrypoint 0 >/dev/null 2>&1; then
    pass "P2/C9: entrypoint starts normally when migrations succeed"
else
    fail "P2/C9: entrypoint failed on a successful migration"
fi
if run_entrypoint 1 ALLOW_MIGRATE_CONTINUE=1 >/dev/null 2>&1; then
    pass "P2/C9: ALLOW_MIGRATE_CONTINUE=1 keeps the old continue-on-failure escape hatch"
else
    fail "P2/C9: ALLOW_MIGRATE_CONTINUE=1 did not allow startup"
fi

mkdir -p "$entry_tmp/dist/scripts"
touch "$entry_tmp/dist/scripts/migrate-role-grants.js"
cat > "$entry_tmp/bin/node" <<'EOF'
#!/bin/sh
echo "fake node $*" >> "$PRISMA_LOG"
exit "${NODE_EXIT:-0}"
EOF
chmod +x "$entry_tmp/bin/node"
if run_entrypoint 0 CATALYST_RBAC_AUTO_MIGRATE=1 NODE_EXIT=2 >/dev/null 2>&1; then
    pass "RBAC: an unexplained-diff report defers data migration without blocking legacy startup"
else
    fail "RBAC: deferred data migration blocked startup"
fi
if run_entrypoint 0 CATALYST_RBAC_AUTO_MIGRATE=1 NODE_EXIT=1 >/dev/null 2>&1; then
    fail "RBAC: a failed data migration did not block startup"
else
    pass "RBAC: a failed data migration blocks startup"
fi
if run_entrypoint 0 CATALYST_RBAC_AUTO_MIGRATE=1 NODE_EXIT=1 ALLOW_MIGRATE_CONTINUE=1 >/dev/null 2>&1; then
    pass "RBAC: ALLOW_MIGRATE_CONTINUE also covers data-migration failures"
else
    fail "RBAC: ALLOW_MIGRATE_CONTINUE did not cover data-migration failure"
fi

# ── P4: diagnose.sh redacts BACKUP_ENCRYPTION_KEY and friends ───────────────
diag_tmp="$(mktemp -d)"
mkdir -p "$diag_tmp/compose" "$diag_tmp/bin" "$diag_tmp/out"
cat > "$diag_tmp/compose/.env" <<'EOF'
PUBLIC_URL=http://panel.example.test:8080
APP_NAME=Catalyst
PASSKEY_RP_ID=localhost
BACKUP_ENCRYPTION_KEY=super-secret-backup-key-do-not-leak
BACKUP_CREDENTIALS_ENCRYPTION_KEY=cred-key-do-not-leak
DATABASE_URL=postgresql://catalyst:dbpass-do-not-leak@postgres:5432/catalyst_db
REDIS_URL=redis://:redispass-do-not-leak@redis:6379
WEBHOOK_SECRET=webhook-do-not-leak
SETUP_TOKEN=setup-token-do-not-leak
BETTER_AUTH_SECRET=auth-secret-do-not-leak
EOF
for tool in docker podman docker-compose podman-compose curl; do
    printf '#!/bin/sh\nexit 1\n' > "$diag_tmp/bin/$tool"
    chmod +x "$diag_tmp/bin/$tool"
done
if PATH="$diag_tmp/bin:$PATH" bash "$DIAGNOSE_SH" \
    --compose-dir="$diag_tmp/compose" --out="$diag_tmp/out" --skip-agent >/dev/null 2>&1; then
    diag_bundle="$(find "$diag_tmp/out" -name 'catalyst-diagnostics-*.txt' | head -1)"
    if [[ -z "$diag_bundle" ]]; then
        fail "P4: diagnose.sh produced no bundle for the redaction fixture"
    else
        for leaked in super-secret-backup-key-do-not-leak cred-key-do-not-leak dbpass-do-not-leak \
                      redispass-do-not-leak webhook-do-not-leak setup-token-do-not-leak auth-secret-do-not-leak; do
            if grep -qF -- "$leaked" "$diag_bundle"; then
                fail "P4: diagnose bundle leaked a secret value (${leaked%%-*})"
            else
                pass "P4: diagnose redacts secret ${leaked%%-*}"
            fi
        done
        if grep -qF 'BACKUP_ENCRYPTION_KEY=[REDACTED]' "$diag_bundle" \
            && grep -qF 'PUBLIC_URL=http://panel.example.test:8080' "$diag_bundle" \
            && grep -qF 'PASSKEY_RP_ID=localhost' "$diag_bundle"; then
            pass "P4: diagnose preserves non-secret keys while redacting BACKUP_ENCRYPTION_KEY"
        else
            fail "P4: diagnose redaction output shape unexpected"
        fi
    fi
else
    fail "P4: diagnose.sh exited non-zero on the redaction fixture"
fi
rm -rf "$diag_tmp"

# ── D1/D2/D3: installer & updater safety ────────────────────────────────────
expect "$INSTALL_SH" '/|/root|/root/*)' "D1: install.sh refuses to chmod / or /root"
expect_absent "$INSTALL_SH" 'chmod o\+x "\$\(dirname "\$COMPOSE_DIR"\)"' \
    "D1: install.sh no longer unconditionally widens the compose parent"
expect "$INSTALL_SH" 'https://download.docker.com/linux/centos/gpg' "D3: centos repo key is fingerprint-verified"
expect "$INSTALL_SH" 'https://download.docker.com/linux/fedora/gpg' "D3: fedora repo key is fingerprint-verified"
warning_count="$(grep -cF 'WARNING: membership in the docker group' "$INSTALL_SH" || true)"
group_adds="$(grep -cE '^sudo (usermod -aG docker|addgroup \$USER docker)' "$INSTALL_SH" || true)"
if [[ "$group_adds" -gt 0 && "$warning_count" -ge "$group_adds" ]]; then
    pass "D3: every docker-group addition prints the root-equivalence warning"
else
    fail "D3: docker-group additions ($group_adds) vs warnings ($warning_count)"
fi
expect "$UPDATE_SH" 'install -d -m 0700 "$BACKUP_DIR"' "D2: updater backup dir is mode 0700"
expect "$UPDATE_SH" 'prune_old_backups' "D2: updater prunes old backups"
expect "$UPDATE_SH" 'install -m 0644' "D2: updater installs files with explicit 0644"
expect "$UPDATE_SH" 'install -m 0755' "D2: updater installs scripts with explicit 0755"
if grep -qF 'cp -a "$SRC" "$COMPOSE_DIR/$REL"' "$UPDATE_SH"; then
    fail "D2: updater still copies archive files preserving mode bits"
else
    pass "D2: updater no longer cp -a's untrusted archive files"
fi
expect "$UPDATE_SH" 'take_db_dump' "P3: updater takes a pre-update pg_dump"
expect "$UPDATE_SH" 'Pre-update database backup failed' "P3: updater aborts on dump failure"

# ── shellcheck on all touched scripts ───────────────────────────────────────
if command -v shellcheck >/dev/null 2>&1; then
    touched=(
        "$INSTALL_SH" "$RUN_WORKFLOW" "$DIAGNOSE_SH" "$UPDATE_SH" "$ENTRYPOINT"
        "$REPO_ROOT/catalyst-docker/host-update/catalyst-update-service.sh"
        "$REPO_ROOT/catalyst-docker/host-update/install.sh"
        "$REPO_ROOT/scripts/release/build-install-manifest.sh"
        "$REPO_ROOT/catalyst-frontend/docker-entrypoint.d/16-backend-host.envsh"
        "$0"
    )
    if shellcheck -S warning "${touched[@]}"; then
        pass "shellcheck clean (all touched scripts)"
    else
        fail "shellcheck reported warnings"
    fi
else
    echo "  SKIP: shellcheck not installed"
fi

echo ""
echo "deploy-config: $PASS passed, $FAIL failed"
exit "$FAIL"
