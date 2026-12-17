#!/usr/bin/env bash
# ╔══════════════════════════════════════════════════════════════════════════════╗
# ║  run-workflow.sh — Local GitHub Actions CI/CD Emulator for Catalyst           ║
# ║  Mirrors .github/workflows/ci.yml so engineers can test before pushing.      ║
# ╚══════════════════════════════════════════════════════════════════════════════╝
#
# ┌──────────────────────────────────────────────────────────────────────────────┐
# │  USAGE                                                                       │
# │                                                                              │
# │  Basic (native — uses host pnpm/cargo):                                       │
# │    EVENT=push ./run-workflow.sh                                              │
# │    EVENT=pull_request ./run-workflow.sh                                      │
# │    EVENT=push DRY_RUN=1 ./run-workflow.sh           # dry-run, no side fx   │
# │    EVENT=push FAIL_FAST=0 ./run-workflow.sh         # continue on error     │
# │                                                                              │
# │  Docker (emulates ubuntu-latest container):                                  │
# │    EVENT=push USE_DOCKER=1 ./run-workflow.sh                                 │
# │    EVENT=pull_request USE_DOCKER=1 ./run-workflow.sh                         │
# │    EVENT=push USE_DOCKER=1 DRY_RUN=1 ./run-workflow.sh                       │
# │                                                                              │
# │  Target a single component:                                                  │
# │    EVENT=push TARGET=backend ./run-workflow.sh                               │
# │    EVENT=push TARGET=frontend ./run-workflow.sh                              │
# │    EVENT=push TARGET=agent ./run-workflow.sh                                 │
# │    EVENT=push TARGET=all ./run-workflow.sh            # default              │
# │                                                                              │
# │  Release / deploy steps (push to main/develop + tags):                      │
# │    Default CI gates (lint, secret scan, test, build, deploy verification,   │
# │    compose smoke) mirror .github/workflows/ci.yml exactly. On push events   │
# │    the release jobs from auto-version.yml are emulated too and MOCKED:      │
# │    - Agent Release Build (cargo build --release --locked, upload binary)    │
# │    - Docker Publish (build + push images to GHCR)                           │
# │    On pull_request events those release steps are skipped entirely.         │
# │    Override:                                                                │
# │      EVENT=push RELEASE_CMD="echo mock-release" ./run-workflow.sh            │
# │      EVENT=push DOCKER_CMD="echo mock-publish" ./run-workflow.sh             │
# │                                                                              │
# │  Override individual step commands (CI gates):                              │
# │    EVENT=push LINT_CMD="eslint ." TEST_CMD="vitest run" ./run-workflow.sh    │
# │                                                                              │
# │  Full combination:                                                           │
# │    EVENT=push USE_DOCKER=1 TARGET=backend FAIL_FAST=0 DRY_RUN=1 \           │
# │      ./run-workflow.sh                                                       │
# │                                                                              │
# │  Show this help:                                                             │
# │    ./run-workflow.sh --help                                                  │
# └──────────────────────────────────────────────────────────────────────────────┘
#/
# ┌──────────────────────────────────────────────────────────────────────────────┐
# │  PREREQUISITES                                                               │
# │                                                                              │
# │  Native mode:                                                                │
# │    - pnpm >= 8       (https://pnpm.io)
# │    - Node.js >= 22   (https://nodejs.org)                                           │
# │    - cargo >= 1.70 (https://rustup.rs) — only if TARGET includes agent       │
# │    - Node.js >= 20 (for some eslint configs that need it)                    │
# │    - Docker or Podman — only for docker publish step or USE_DOCKER=1         │
# │                                                                              │
# │  Docker mode:                                                                │
# │    - Docker (docker) OR Podman (podman)                                      │
# │    - Internet access on first run to pull node:22-alpine               │
# │      and rust:1.93-bookworm images                                           │
# │                                                                              │
# │  Both modes:                                                                 │
# │    - Run from the repository root (where package.json lives)                 │
# │    - No GitHub token or network access required (dry-run skips network)      │
# └──────────────────────────────────────────────────────────────────────────────┘
#/
# ┌──────────────────────────────────────────────────────────────────────────────┐
# │  HOW TRIGGERS DIFFER                                                         │
# │                                                                              │
# │  EVENT=push:                                                                 │
# │    - Simulates a pre-push local check (GitHub CI no longer runs on push).   │
# │    - Runs CI gates + build + mocked agent release + docker publish.         │
# │    - Pushes to main go straight to auto-version.yml release builds there.   │
# │    - Agent release only runs when current git HEAD is a v* tag.              │
# │    - Docker publish only runs when relevant paths changed.                   │
# │                                                                              │
# │  EVENT=pull_request:                                                         │
# │    - Simulates a PR check.                                                   │
# │    - Runs lint + test + build (no deploy).                                   │
# │    - Maps to: on.pull_request in .github/workflows/ci.yml                   │
# │                                                                              │
# │  The actual GitHub workflow uses path filters to skip CI on irrelevant      │
# │  changes. Locally we always run everything unless TARGET narrows the scope.  │
# └──────────────────────────────────────────────────────────────────────────────┘
#/
# ┌──────────────────────────────────────────────────────────────────────────────┐
# │  HOW TO ADD NEW STEPS                                                        │
# │                                                                              │
# │  1. Define a new function: step_my_step() { ... }                            │
# │     — Follow the pattern of existing step_* functions below.                 │
# │     — Use run_step "My Step Name" <command> to get logging + timing.         │
# │     — Check DRY_RUN before executing real commands.                          │
# │                                                                              │
# │  2. Register it in register_steps():                                        │
# │     — Add to the STEPS array: STEPS+=("my_step:My New Step")                │
# │     — Order matters — steps execute sequentially.                            │
# │                                                                              │
# │  3. Update .github/workflows/ci.yml to match:                               │
# │     — Add a matching job or step in the corresponding section.              │
# │     — Keep the local script and YAML in sync.                               │
# │                                                                              │
# │  4. (Optional) Make the step conditional on EVENT or TARGET:                │
# │     — See should_run_step() for filtering logic.                            │
# └──────────────────────────────────────────────────────────────────────────────┘
#/
set -euo pipefail

# ╔══════════════════════════════════════════════════════════════════════════════╗
# ║  CONFIGURATION                                                               ║
# ╚══════════════════════════════════════════════════════════════════════════════╝

# --- CLI args take precedence over env vars ---
if [[ "${1:-}" == "--help" || "${1:-}" == "-h" ]]; then
  sed -n '3,/^$/p' "$0" | sed 's/^# //' || true
  exit 0
fi
# --list-steps prints the registered step list for the current EVENT/TARGET
# without executing anything (tests/33 compares it with ci.yml's job list).
LIST_STEPS=0
if [[ "${1:-}" == "--list-steps" ]]; then
  LIST_STEPS=1
fi

# Trigger event: push | pull_request
# Maps to: on: [push, pull_request] in .github/workflows/ci.yml
EVENT="${EVENT:-push}"

# Dry-run: print what would run without side effects
# No equivalent in GHA — this is a local-only safety flag
DRY_RUN="${DRY_RUN:-0}"

# Fail-fast: exit on first step failure (default: on, matching GHA default)
# Maps to: jobs.<job>.strategy.fail-fast (though we're single-job here)
FAIL_FAST="${FAIL_FAST:-1}"

# Target component: backend | frontend | agent | all
# Maps to: paths: filters in on.push.paths / on.pull_request.paths
TARGET="${TARGET:-all}"

# Docker mode: run inside a container approximating ubuntu-latest
# Maps to: runs-on: ubuntu-latest / container: in GHA
USE_DOCKER="${USE_DOCKER:-0}"

# Override commands (empty = auto-detect from package.json / Cargo.toml)
INSTALL_CMD="${INSTALL_CMD:-}"
LINT_CMD="${LINT_CMD:-}"
TEST_CMD="${TEST_CMD:-}"
RELEASE_CMD="${RELEASE_CMD:-}"
DOCKER_CMD="${DOCKER_CMD:-}"

# Color codes (disabled if not a terminal)
if [[ -t 1 ]]; then
  C_RED='\033[0;31m'
  C_GREEN='\033[0;32m'
  C_YELLOW='\033[0;33m'
  C_CYAN='\033[0;36m'
  C_BOLD='\033[1m'
  C_RESET='\033[0m'
else
  C_RED='' C_GREEN='' C_YELLOW='' C_CYAN='' C_BOLD='' C_RESET=''
fi

# ╔══════════════════════════════════════════════════════════════════════════════╗
# ║  STEP REGISTRY                                                               ║
# ╚══════════════════════════════════════════════════════════════════════════════╝

# Each entry: "function_name:Display Name"
# Order here = execution order.
STEPS=()
register_steps() {
  STEPS=(
    "checkout_env:Checkout & Environment Setup"
    "install_deps:Dependency Install"
    "lint:Lint & Static Analysis"
    "test:Unit & Integration Tests"
    "build_verify:Build Verification"
    "shell_lint:Shell Lint & Bash Regression"
    "playwright:Browser E2E (Playwright)"
    "secret_scan:Secret Scan"
    "deploy_verify:Deploy Verification"
    "compose_smoke:Compose Smoke Test"
  )

  # Release steps emulate auto-version.yml (not ci.yml) on push events.
  if [[ "$EVENT" == "push" ]]; then
    # Agent release only when on a v* tag
    # Maps to: agent-release: job in auto-version.yml (ref vX.Y.Z)
    local current_tag
    current_tag=$(git tag --points-at HEAD 2>/dev/null | grep -E '^v' | head -1 || true)
    if [[ -n "$current_tag" ]]; then
      STEPS+=("agent_release:Agent Release Build")
    fi

    # Docker publish (always registered — the step itself detects changes)
    # Maps to: publish-images / merge-images / smoke-test-images /
    # promote-images in auto-version.yml
    STEPS+=("docker_publish:Docker Publish")
  fi
}

# ╔══════════════════════════════════════════════════════════════════════════════╗
# ║  UTILITY FUNCTIONS                                                           ║
# ╚══════════════════════════════════════════════════════════════════════════════╝

# Timer helpers — emulate GHA's automatic step timing
declare -A STEP_STARTS
declare -A STEP_DURATIONS
declare -A STEP_STATUSES
declare -A STEP_EXIT_CODES

now_ms() { date +%s%3N; }

# Check whether a step should run based on TARGET and EVENT
# Maps to: paths: filters + if: conditionals in GHA
should_run_step() {
  local step_fn="$1"
  case "$step_fn" in
    checkout_env|install_deps)
      # Always run — maps to: steps that have no if: conditional
      return 0
      ;;
    lint|test)
      # Run for all targets — these are universal CI gates
      return 0
      ;;
    build_verify)
      # Runs for both events — maps to: build: job (needs: [lint, test], no if:)
      return 0
      ;;
    shell_lint|playwright)
      # PR gates in ci.yml (shell-lint + Browser E2E jobs).
      return 0
      ;;
    secret_scan|deploy_verify|compose_smoke)
      # PR gates in ci.yml; also run on the push-to-main gate via workflow_call.
      return 0
      ;;
    agent_release)
      # Only on push + v* tag — registered conditionally above
      # Maps to: if: startsWith(github.ref, 'refs/tags/v') in GHA
      return 0
      ;;
    docker_publish)
      # Only on push — registered conditionally above
      # Maps to: if: github.event_name == 'push' in GHA
      return 0
      ;;
    *)
      return 0
      ;;
  esac
}

# Detect which package managers are present
# Maps to: the container: image selection in GHA (node vs rust)
detect_tools() {
  HAS_PNPM=0
  HAS_CARGO=0
  HAS_PROTOC=0
  command -v pnpm &>/dev/null && HAS_PNPM=1
  command -v cargo &>/dev/null && HAS_CARGO=1
  command -v protoc &>/dev/null && HAS_PROTOC=1

  if [[ "$TARGET" != "all" ]]; then
    # Narrow detection to requested target
    case "$TARGET" in
      backend|frontend) HAS_CARGO=0; HAS_PROTOC=0 ;;
      agent) HAS_PNPM=0 ;;
    esac
  fi

  # Detect Docker/Podman for docker publish step
  HAS_DOCKER=0
  command -v docker &>/dev/null && HAS_DOCKER=1
  if [[ "$HAS_DOCKER" -eq 0 ]]; then
    command -v podman &>/dev/null && HAS_DOCKER=1
  fi
}

# Print a step header — emulates the ::group:: annotation in GHA logs
step_header() {
  local name="$1"
  echo ""
  echo -e "${C_CYAN}${C_BOLD}=== STEP: ${name} ===${C_RESET}"
  echo -e "${C_CYAN}$(printf '=%.0s' {1..60})${C_RESET}"
}

# Run a single command with timing and exit-code capture
# Maps to: each `run:` key under steps: in GHA
# Args: step_name  command [arg...]
run_step() {
  local step_name="$1"; shift
  local cmd=("$@")

  STEP_STARTS["$step_name"]=$(now_ms)

  if [[ "$DRY_RUN" == "1" ]]; then
    echo -e "  ${C_YELLOW}[DRY-RUN]${C_RESET} Would run: ${cmd[*]}"
    STEP_STATUSES["$step_name"]="SKIPPED"
    STEP_EXIT_CODES["$step_name"]=0
    STEP_DURATIONS["$step_name"]="0ms"
    echo -e "  ${C_YELLOW}Status: SKIPPED (dry-run) | Exit: 0 | Duration: 0ms${C_RESET}"
    return 0
  fi

  local exit_code=0
  # Run the command; capture exit code without set -e killing us here
  # Maps to: continue-on-error: false (default) in GHA
  if "${cmd[@]}" 2>&1; then
    exit_code=$?
  else
    exit_code=$?
  fi

  local end_ms; end_ms=$(now_ms)
  local delta_ms=$(( end_ms - STEP_STARTS["$step_name"] ))
  local duration="${delta_ms}ms"
  if (( delta_ms >= 1000 )); then
    duration="$(( delta_ms / 1000 )).$(( (delta_ms % 1000) / 100 ))s"
  fi

  STEP_DURATIONS["$step_name"]="$duration"
  STEP_EXIT_CODES["$step_name"]="$exit_code"

  if [[ "$exit_code" -eq 0 ]]; then
    STEP_STATUSES["$step_name"]="PASS"
    echo -e "  ${C_GREEN}Status: PASS | Exit: ${exit_code} | Duration: ${duration}${C_RESET}"
  else
    STEP_STATUSES["$step_name"]="FAIL"
    echo -e "  ${C_RED}Status: FAIL | Exit: ${exit_code} | Duration: ${duration}${C_RESET}"
  fi

  return "$exit_code"
}

# ╔══════════════════════════════════════════════════════════════════════════════╗
# ║  STEP IMPLEMENTATIONS                                                        ║
# ╚══════════════════════════════════════════════════════════════════════════════╝

# ── Step 1: Checkout & Environment Setup ──────────────────────────────────────
# Maps to:
#   - uses: actions/checkout@v6
#   - env: block at job level
#   - Cache restore steps
step_checkout_env() {
  step_header "Checkout & Environment Setup"
  local step_name="checkout_env"

  if ! should_run_step "$step_name"; then
    echo -e "  ${C_YELLOW}Skipped (does not match TARGET=${TARGET})${C_RESET}"
    STEP_STATUSES["$step_name"]="SKIP"
    STEP_EXIT_CODES["$step_name"]=0
    STEP_DURATIONS["$step_name"]="-"
    return 0
  fi

  # --- Verify we're in the repo root ---
  # GHA actions/checkout puts you at $GITHUB_WORKSPACE (repo root)
  if [[ ! -f "package.json" ]]; then
    echo -e "  ${C_RED}ERROR: Not in repository root (no package.json found).${C_RESET}"
    echo -e "  ${C_RED}Run this script from the catalyst root directory.${C_RESET}"
    STEP_STATUSES["$step_name"]="FAIL"
    STEP_EXIT_CODES["$step_name"]=1
    STEP_DURATIONS["$step_name"]="-"
    return 1
  fi

  # --- Detect available tools ---
  detect_tools

  # --- Print environment info (like $GITHUB_ENV + runner diagnostics) ---
  local env_ok=1
  echo -e "  ${C_BOLD}Event:${C_RESET}        ${EVENT}"
  echo -e "  ${C_BOLD}Target:${C_RESET}       ${TARGET}"
  echo -e "  ${C_BOLD}Dry-run:${C_RESET}      ${DRY_RUN}"
  echo -e "  ${C_BOLD}Fail-fast:${C_RESET}    ${FAIL_FAST}"
  echo -e "  ${C_BOLD}Docker:${C_RESET}       ${USE_DOCKER}"
  echo ""
  echo -e "  ${C_BOLD}Detected tools:${C_RESET}"

  if [[ "$HAS_PNPM" -eq 1 ]]; then
    echo -e "    pnpm:     $(pnpm --version)"
  else
    echo -e "    pnpm:     ${C_RED}NOT FOUND${C_RESET}"
    [[ "$TARGET" != "agent" ]] && env_ok=0
  fi

  if [[ "$HAS_CARGO" -eq 1 ]]; then
    echo -e "    cargo:    $(cargo --version)"
  else
    echo -e "    cargo:    ${C_RED}NOT FOUND${C_RESET}"
    [[ "$TARGET" == "agent" || "$TARGET" == "all" ]] && env_ok=0
  fi

  if [[ "$HAS_PROTOC" -eq 1 ]]; then
    echo -e "    protoc:   $(protoc --version 2>/dev/null || echo 'unknown')"
  else
    echo -e "    protoc:   ${C_YELLOW}NOT FOUND${C_RESET}"
    echo -e "              ${C_YELLOW}(cargo clippy/test/build may fail for agent)${C_RESET}"
  fi

  echo -e "    git:      $(git --version 2>/dev/null || echo 'NOT FOUND')"

  if [[ "$HAS_DOCKER" -eq 1 ]]; then
    local docker_runtime
    docker_runtime="docker"
    command -v podman &>/dev/null && docker_runtime="podman"
    echo -e "    docker:   ${docker_runtime}"
  else
    echo -e "    docker:   ${C_YELLOW}NOT FOUND (docker publish will be mocked)${C_RESET}"
  fi

  echo ""

  # --- Git context (like $GITHUB_SHA, $GITHUB_REF) ---
  local current_tag
  current_tag=$(git tag --points-at HEAD 2>/dev/null | grep -E '^v' | head -1 || true)
  echo -e "  ${C_BOLD}Git context:${C_RESET}"
  echo -e "    SHA:      $(git rev-parse HEAD 2>/dev/null || echo 'N/A')"
  echo -e "    Branch:   $(git rev-parse --abbrev-ref HEAD 2>/dev/null || echo 'N/A')"
  echo -e "    Tag:      ${current_tag:-none}"
  echo -e "    Status:   $(git status --porcelain 2>/dev/null | wc -l | tr -d ' ') modified files"
  echo ""

  if [[ -n "$current_tag" ]]; then
    echo -e "  ${C_GREEN}${C_BOLD}Release detected: ${current_tag} — agent-release step will run${C_RESET}"
  fi

  # --- Fail if required tools are missing ---
  if [[ "$env_ok" -eq 0 ]]; then
    echo -e "  ${C_RED}Required tools missing — cannot continue.${C_RESET}"
    echo -e "  ${C_RED}Install missing tools or set TARGET to skip them.${C_RESET}"
    STEP_STATUSES["$step_name"]="FAIL"
    STEP_EXIT_CODES["$step_name"]=1
    STEP_DURATIONS["$step_name"]="-"
    return 1
  fi

  STEP_STARTS["$step_name"]=$(now_ms) # reset so duration is tiny
  local end_ms; end_ms=$(now_ms)
  STEP_DURATIONS["$step_name"]="$(( end_ms - STEP_STARTS["$step_name"] ))ms"
  STEP_STATUSES["$step_name"]="PASS"
  STEP_EXIT_CODES["$step_name"]=0
  echo -e "  ${C_GREEN}Status: PASS | Duration: ${STEP_DURATIONS[$step_name]}${C_RESET}"
  return 0
}

# ── Step 2: Dependency Install ────────────────────────────────────────────────
# Maps to:
#   - pnpm install --frozen-lockfile         (ci.yml lint/test/build jobs)
#   - cargo fetch                           (ci.yml lint/test/build jobs)
#   - Cache: actions/cache@v5 for pnpm store (not node_modules) and cargo registry
step_install_deps() {
  step_header "Dependency Install"
  local step_name="install_deps"

  if ! should_run_step "$step_name"; then
    echo -e "  ${C_YELLOW}Skipped (does not match TARGET=${TARGET})${C_RESET}"
    STEP_STATUSES["$step_name"]="SKIP"
    STEP_EXIT_CODES["$step_name"]=0
    STEP_DURATIONS["$step_name"]="-"
    return 0
  fi

  STEP_STARTS["$step_name"]=$(now_ms)
  local overall_exit=0

  # --- pnpm workspace install ---
  # Maps to: pnpm install --frozen-lockfile in ci.yml
  if [[ "$HAS_PNPM" -eq 1 ]]; then
    echo -e "  ${C_BOLD}[pnpm] Installing workspace dependencies...${C_RESET}"
    local pnpm_cmd="${INSTALL_CMD:-pnpm install --frozen-lockfile}"
    if ! run_step "${step_name}_pnpm" bash -c "$pnpm_cmd"; then
      overall_exit=1
    fi

    # Generate Prisma client (backend only)
    # Maps to: npx prisma generate in ci.yml
    if [[ "$overall_exit" -eq 0 && ("$TARGET" == "backend" || "$TARGET" == "all") ]]; then
      echo -e "  ${C_BOLD}[prisma] Generating client...${C_RESET}"
      if ! run_step "${step_name}_prisma" bash -c "cd catalyst-backend && npx prisma generate"; then
        overall_exit=1
      fi
    fi

    # Apply committed migrations and verify they match schema.prisma.
    # Maps to: pnpm run db:migrate:deploy + db:migrate:diff in ci.yml test: job
    if [[ "$overall_exit" -eq 0 && ("$TARGET" == "backend" || "$TARGET" == "all") ]]; then
      echo -e "  ${C_BOLD}[prisma] Applying committed migrations...${C_RESET}"
      if ! run_step "${step_name}_db_migrate_deploy" bash -c "node scripts/ci/ensure-shadow-db.mjs && pnpm --filter catalyst-backend run db:migrate:deploy"; then
        overall_exit=1
      fi
      if [[ "$overall_exit" -eq 0 ]]; then
        echo -e "  ${C_BOLD}[prisma] Checking migration drift...${C_RESET}"
        if ! run_step "${step_name}_db_migrate_diff" bash -c "pnpm --filter catalyst-backend run db:migrate:diff"; then
          overall_exit=1
        fi
      fi
    fi
    # HOOK(tests/tooling): `prisma migrate deploy` +
    # `prisma migrate diff --exit-code` validation belongs to the
    # tests/tooling agent — mirror the ci.yml test: step here too.
  fi

  # --- Cargo fetch (agent) ---
  # Maps to: cargo fetch in ci.yml
  if [[ "$HAS_CARGO" -eq 1 && "$overall_exit" -eq 0 ]]; then
    echo -e "  ${C_BOLD}[cargo] Fetching dependencies...${C_RESET}"
    if ! run_step "${step_name}_cargo" cargo fetch --manifest-path catalyst-agent/Cargo.toml; then
      overall_exit=1
    fi
  fi

  # Aggregate sub-step results into the parent step
  local end_ms; end_ms=$(now_ms)
  local delta_ms=$(( end_ms - STEP_STARTS["$step_name"] ))
  STEP_DURATIONS["$step_name"]="$(( delta_ms / 1000 )).$(( (delta_ms % 1000) / 100 ))s"

  if [[ "$overall_exit" -eq 0 ]]; then
    STEP_STATUSES["$step_name"]="PASS"
    STEP_EXIT_CODES["$step_name"]=0
    echo -e "  ${C_GREEN}Overall: PASS | Duration: ${STEP_DURATIONS[$step_name]}${C_RESET}"
  else
    STEP_STATUSES["$step_name"]="FAIL"
    STEP_EXIT_CODES["$step_name"]="$overall_exit"
    echo -e "  ${C_RED}Overall: FAIL | Duration: ${STEP_DURATIONS[$step_name]}${C_RESET}"
  fi

  return "$overall_exit"
}

# ── Step 3: Lint & Static Analysis ────────────────────────────────────────────
# Maps to .github/workflows/ci.yml lint: job:
#   - pnpm --filter catalyst-backend/frontend run lint
#   - frontend tsc (backend typecheck hook belongs to the tests/tooling agent)
#   - i18n gates + OpenAPI contract
#   - pnpm audit --audit-level=high (blocking)
#   - cargo fmt/check/clippy
#   - cargo audit / cargo deny (blocking, pinned versions)
step_lint() {
  step_header "Lint & Static Analysis"
  local step_name="lint"

  if ! should_run_step "$step_name"; then
    echo -e "  ${C_YELLOW}Skipped (does not match TARGET=${TARGET})${C_RESET}"
    STEP_STATUSES["$step_name"]="SKIP"
    STEP_EXIT_CODES["$step_name"]=0
    STEP_DURATIONS["$step_name"]="-"
    return 0
  fi

  STEP_STARTS["$step_name"]=$(now_ms)
  local overall_exit=0

  # --- pnpm lint (eslint) ---
  # Maps to: pnpm --filter catalyst-backend run lint + pnpm --filter catalyst-frontend run lint in ci.yml lint: job
  # Runs ESLint for both backend and frontend workspace packages
  if [[ "$HAS_PNPM" -eq 1 ]]; then
    echo -e "  ${C_BOLD}[pnpm] Running ESLint (backend)...${C_RESET}"
    if ! run_step "${step_name}_eslint_backend" bash -c "pnpm --filter catalyst-backend run lint"; then
      overall_exit=1
    fi

    echo -e "  ${C_BOLD}[pnpm] Running ESLint (frontend)...${C_RESET}"
    if ! run_step "${step_name}_eslint_frontend" bash -c "pnpm --filter catalyst-frontend run lint"; then
      overall_exit=1
    fi

    # Typecheck backend (maps to: pnpm --filter catalyst-backend run typecheck in ci.yml lint: job)
    echo -e "  ${C_BOLD}[pnpm] Typechecking backend...${C_RESET}"
    if ! run_step "${step_name}_typecheck_backend" bash -c "pnpm --filter catalyst-backend run typecheck"; then
      overall_exit=1
    fi

    # Typecheck frontend (maps to: cd catalyst-frontend && npx tsc --noEmit in ci.yml lint: job)
    echo -e "  ${C_BOLD}[pnpm] Typechecking frontend...${C_RESET}"
    if ! run_step "${step_name}_typecheck_frontend" bash -c "pnpm --filter catalyst-frontend run typecheck"; then
      overall_exit=1
    fi
    # HOOK(tests/tooling): backend typecheck
    # (`pnpm --filter catalyst-backend run typecheck`) belongs to the
    # tests/tooling agent — mirror the ci.yml lint: step here too.

    # Translation gates (maps to: pnpm i18n:check + i18n:verify + i18n:hardcoded in ci.yml lint: job)
    echo -e "  ${C_BOLD}[pnpm] Checking translation catalogs...${C_RESET}"
    if ! run_step "${step_name}_i18n_check" bash -c "pnpm i18n:check"; then
      overall_exit=1
    fi

    echo -e "  ${C_BOLD}[pnpm] Verifying translation extraction...${C_RESET}"
    if ! run_step "${step_name}_i18n_verify" bash -c "pnpm --filter catalyst-frontend run i18n:verify"; then
      overall_exit=1
    fi

    echo -e "  ${C_BOLD}[pnpm] Checking for new hardcoded strings...${C_RESET}"
    if ! run_step "${step_name}_i18n_hardcoded" bash -c "pnpm i18n:hardcoded"; then
      overall_exit=1
    fi

    # Published API contract (maps to: pnpm --filter catalyst-backend run openapi:check in ci.yml lint: job)
    echo -e "  ${C_BOLD}[pnpm] Verifying OpenAPI contract is current...${C_RESET}"
    if ! run_step "${step_name}_openapi_check" bash -c "pnpm --filter catalyst-backend run openapi:check"; then
      overall_exit=1
    fi

    # Validation contract helper (maps to: node scripts/audit-validation-contract.mjs in ci.yml lint: job)
    echo -e "  ${C_BOLD}[pnpm] Checking request-body validation contract...${C_RESET}"
    if ! run_step "${step_name}_validation_contract" bash -c "cd catalyst-backend && node scripts/audit-validation-contract.mjs"; then
      overall_exit=1
    fi

    # Tooling regression tests (maps to: pnpm test:tooling in ci.yml lint: job)
    echo -e "  ${C_BOLD}[pnpm] Running tooling regression tests...${C_RESET}"
    if ! run_step "${step_name}_tooling_tests" bash -c "pnpm test:tooling"; then
      overall_exit=1
    fi

    # Workspace packages (maps to: MCP server / plugin SDK steps in ci.yml)
    echo -e "  ${C_BOLD}[pnpm] Linting and typechecking MCP server...${C_RESET}"
    if ! run_step "${step_name}_mcp_lint" bash -c "pnpm --filter @catalyst/mcp-server run lint"; then
      overall_exit=1
    fi
    if ! run_step "${step_name}_mcp_typecheck" bash -c "pnpm --filter @catalyst/mcp-server run typecheck"; then
      overall_exit=1
    fi
    echo -e "  ${C_BOLD}[pnpm] Linting and typechecking plugin SDK...${C_RESET}"
    if ! run_step "${step_name}_sdk_lint" bash -c "pnpm --filter @catalyst/plugin-sdk run lint"; then
      overall_exit=1
    fi
    if ! run_step "${step_name}_sdk_typecheck" bash -c "pnpm --filter @catalyst/plugin-sdk run typecheck"; then
      overall_exit=1
    fi

    # Security audit (blocking — maps to: pnpm audit --audit-level=high in ci.yml lint: job)
    if [[ "$overall_exit" -eq 0 ]]; then
      echo -e "  ${C_BOLD}[pnpm] Security audit...${C_RESET}"
      if ! run_step "${step_name}_audit" bash -c "pnpm audit --audit-level=high"; then
        overall_exit=1
      fi
    fi
  fi

  # --- Cargo lint (fmt + check + clippy) + cargo audits ---
  # Maps to ci.yml lint: job. Cargo audit/deny are blocking there, so they are
  # blocking here too (the old emulator omitted them entirely — audit B2).
  if [[ "$HAS_CARGO" -eq 1 && ("$TARGET" == "agent" || "$TARGET" == "all") ]]; then
    echo -e "  ${C_BOLD}[cargo] Checking formatting...${C_RESET}"
    if ! run_step "${step_name}_fmt" cargo fmt --manifest-path catalyst-agent/Cargo.toml -- --check; then
      overall_exit=1
    fi

    # cargo check must run before clippy so compilation artifacts exist
    # (matches ci.yml order).
    if [[ "$overall_exit" -eq 0 ]]; then
      echo -e "  ${C_BOLD}[cargo] Running cargo check...${C_RESET}"
      if ! run_step "${step_name}_cargo_check" cargo check --manifest-path catalyst-agent/Cargo.toml; then
        overall_exit=1
      fi
    fi

    if [[ "$overall_exit" -eq 0 ]]; then
      echo -e "  ${C_BOLD}[cargo] Running Clippy...${C_RESET}"
      if ! run_step "${step_name}_clippy" cargo clippy --manifest-path catalyst-agent/Cargo.toml -- -D warnings; then
        overall_exit=1
      fi
    fi

    if [[ "$overall_exit" -eq 0 ]]; then
      echo -e "  ${C_BOLD}[cargo] Installing pinned cargo-audit/cargo-deny...${C_RESET}"
      if ! run_step "${step_name}_cargo_audit_tools" bash -c 'command -v cargo-audit >/dev/null 2>&1 || cargo install --locked cargo-audit --version 0.23.0; command -v cargo-deny >/dev/null 2>&1 || cargo install --locked cargo-deny --version 0.22.3'; then
        overall_exit=1
      fi

      echo -e "  ${C_BOLD}[cargo] Cargo audit (blocking)...${C_RESET}"
      if ! run_step "${step_name}_cargo_audit" bash -c 'mkdir -p /tmp/audit-home && printf "[advisories]\nignore = [\"RUSTSEC-2023-0071\", \"RUSTSEC-2026-0543\"]\n" > /tmp/audit-home/audit.toml && CARGO_HOME=/tmp/audit-home cargo audit -f catalyst-agent/Cargo.lock'; then
        overall_exit=1
      fi

      echo -e "  ${C_BOLD}[cargo] Cargo deny (blocking)...${C_RESET}"
      if ! run_step "${step_name}_cargo_deny" bash -c 'if [ ! -f catalyst-agent/deny.toml ] && [ ! -f deny.toml ]; then printf "[advisories]\nversion = 2\n[licenses]\nversion = 2\n[bans]\nversion = 2\n[sources]\nversion = 2\n" > /tmp/catalyst-deny.toml; cargo deny --manifest-path catalyst-agent/Cargo.toml --config /tmp/catalyst-deny.toml check; else cargo deny --manifest-path catalyst-agent/Cargo.toml check; fi'; then
        overall_exit=1
      fi
    fi
  fi

  # Aggregate
  local end_ms; end_ms=$(now_ms)
  local delta_ms=$(( end_ms - STEP_STARTS["$step_name"] ))
  STEP_DURATIONS["$step_name"]="$(( delta_ms / 1000 )).$(( (delta_ms % 1000) / 100 ))s"

  if [[ "$overall_exit" -eq 0 ]]; then
    STEP_STATUSES["$step_name"]="PASS"
    STEP_EXIT_CODES["$step_name"]=0
    echo -e "  ${C_GREEN}Overall: PASS | Duration: ${STEP_DURATIONS[$step_name]}${C_RESET}"
  else
    STEP_STATUSES["$step_name"]="FAIL"
    STEP_EXIT_CODES["$step_name"]="$overall_exit"
    echo -e "  ${C_RED}Overall: FAIL | Duration: ${STEP_DURATIONS[$step_name]}${C_RESET}"
  fi

  return "$overall_exit"
}

# ── Step 4: Unit & Integration Tests ──────────────────────────────────────────
# Maps to:
#   - pnpm --filter catalyst-backend run test  (ci.yml test: job)
#   - cargo test                            (ci.yml test: job)
step_test() {
  step_header "Unit & Integration Tests"
  local step_name="test"

  if ! should_run_step "$step_name"; then
    echo -e "  ${C_YELLOW}Skipped (does not match TARGET=${TARGET})${C_RESET}"
    STEP_STATUSES["$step_name"]="SKIP"
    STEP_EXIT_CODES["$step_name"]=0
    STEP_DURATIONS["$step_name"]="-"
    return 0
  fi

  STEP_STARTS["$step_name"]=$(now_ms)
  local overall_exit=0

  # --- pnpm tests (vitest) ---
  # Maps to: pnpm --filter catalyst-backend run test in ci.yml test: job
  if [[ "$HAS_PNPM" -eq 1 ]]; then
    # Migration/schema drift gate (maps to: Verify migrations match schema in ci.yml test: job)
    if [[ -n "${DATABASE_URL:-}" ]]; then
      echo -e "  ${C_BOLD}[pnpm] Verifying migrations match schema...${C_RESET}"
      if ! run_step "${step_name}_drift_check" bash -c "pnpm --filter catalyst-backend run db:drift-check"; then
        overall_exit=1
      fi
    fi

    echo -e "  ${C_BOLD}[pnpm] Running Vitest across workspace...${C_RESET}"
    local test_cmd="${TEST_CMD:-pnpm --filter catalyst-backend run test}"
    if ! run_step "${step_name}_vitest" bash -c "$test_cmd"; then
      overall_exit=1
    fi

    # Frontend Vitest (maps to: pnpm --filter catalyst-frontend run test in ci.yml test: job)
    echo -e "  ${C_BOLD}[pnpm] Running frontend Vitest...${C_RESET}"
    if ! run_step "${step_name}_vitest_frontend" bash -c "pnpm --filter catalyst-frontend run test"; then
      overall_exit=1
    fi

    # Workspace package tests (maps to: MCP server / plugin SDK test steps in ci.yml)
    echo -e "  ${C_BOLD}[pnpm] Running MCP server tests...${C_RESET}"
    if ! run_step "${step_name}_mcp_tests" bash -c "pnpm --filter @catalyst/mcp-server run test"; then
      overall_exit=1
    fi
    echo -e "  ${C_BOLD}[pnpm] Running plugin SDK tests...${C_RESET}"
    if ! run_step "${step_name}_sdk_tests" bash -c "pnpm --filter @catalyst/plugin-sdk run test"; then
      overall_exit=1
    fi
    # HOOK(tests/tooling): Playwright E2E and package test wiring belong to
    # the tests/tooling agent — mirror the ci.yml test: steps here too.
  fi

  # --- Cargo tests ---
  # Maps to: cargo test in ci.yml test: job
  if [[ "$HAS_CARGO" -eq 1 && ("$TARGET" == "agent" || "$TARGET" == "all") && "$overall_exit" -eq 0 ]]; then
    echo -e "  ${C_BOLD}[cargo] Running tests...${C_RESET}"
    if ! run_step "${step_name}_cargo" cargo test --manifest-path catalyst-agent/Cargo.toml; then
      overall_exit=1
    fi
  fi

  # Aggregate
  local end_ms; end_ms=$(now_ms)
  local delta_ms=$(( end_ms - STEP_STARTS["$step_name"] ))
  STEP_DURATIONS["$step_name"]="$(( delta_ms / 1000 )).$(( (delta_ms % 1000) / 100 ))s"

  if [[ "$overall_exit" -eq 0 ]]; then
    STEP_STATUSES["$step_name"]="PASS"
    STEP_EXIT_CODES["$step_name"]=0
    echo -e "  ${C_GREEN}Overall: PASS | Duration: ${STEP_DURATIONS[$step_name]}${C_RESET}"
  else
    STEP_STATUSES["$step_name"]="FAIL"
    STEP_EXIT_CODES["$step_name"]="$overall_exit"
    echo -e "  ${C_RED}Overall: FAIL | Duration: ${STEP_DURATIONS[$step_name]}${C_RESET}"
  fi

  return "$overall_exit"
}

# ── Step 5: Build Verification (push only) ────────────────────────────────────
# Maps to:
#   - pnpm run build (backend + frontend)    (ci.yml build: job)
#   - cargo build                           (ci.yml build: job)
step_build_verify() {
  step_header "Build Verification"
  local step_name="build_verify"

  if ! should_run_step "$step_name"; then
    echo -e "  ${C_YELLOW}Skipped (does not match TARGET=${TARGET})${C_RESET}"
    STEP_STATUSES["$step_name"]="SKIP"
    STEP_EXIT_CODES["$step_name"]=0
    STEP_DURATIONS["$step_name"]="-"
    return 0
  fi

  STEP_STARTS["$step_name"]=$(now_ms)
  local overall_exit=0

  # --- pnpm build ---
  # Maps to: pnpm run build:backend + build:frontend in ci.yml build: job
  if [[ "$HAS_PNPM" -eq 1 ]]; then
    echo -e "  ${C_BOLD}[pnpm] Building workspace...${C_RESET}"
    if ! run_step "${step_name}_pnpm" bash -c "pnpm run build:backend && pnpm run build:frontend"; then
      overall_exit=1
    fi

    echo -e "  ${C_BOLD}[pnpm] Building plugin SDKs...${C_RESET}"
    if ! run_step "${step_name}_sdk" bash -c "pnpm --filter @catalyst/plugin-sdk run build && pnpm --filter @catalyst/plugin-sdk-cli exec pwd | grep -q plugin-sdk/cli && pnpm --filter @catalyst/plugin-sdk-cli run build"; then
      overall_exit=1
    fi
  fi

  # --- Cargo build (debug for speed locally; release in GHA) ---
  # Maps to: cargo build in ci.yml build: job
  if [[ "$HAS_CARGO" -eq 1 && ("$TARGET" == "agent" || "$TARGET" == "all") && "$overall_exit" -eq 0 ]]; then
    echo -e "  ${C_BOLD}[cargo] Building agent (debug mode for speed)...${C_RESET}"
    if ! run_step "${step_name}_cargo" cargo build --manifest-path catalyst-agent/Cargo.toml; then
      overall_exit=1
    fi

    # Audit C10: a build must not re-resolve Cargo.lock.
    if [[ "$overall_exit" -eq 0 && "$DRY_RUN" != "1" ]]; then
      echo -e "  ${C_BOLD}[cargo] Verifying Cargo.lock is unchanged...${C_RESET}"
      if ! run_step "${step_name}_cargo_lock" git diff --exit-code -- catalyst-agent/Cargo.lock; then
        overall_exit=1
      fi
    fi
  fi

  # Aggregate
  local end_ms; end_ms=$(now_ms)
  local delta_ms=$(( end_ms - STEP_STARTS["$step_name"] ))
  STEP_DURATIONS["$step_name"]="$(( delta_ms / 1000 )).$(( (delta_ms % 1000) / 100 ))s"

  if [[ "$overall_exit" -eq 0 ]]; then
    STEP_STATUSES["$step_name"]="PASS"
    STEP_EXIT_CODES["$step_name"]=0
    echo -e "  ${C_GREEN}Overall: PASS | Duration: ${STEP_DURATIONS[$step_name]}${C_RESET}"
  else
    STEP_STATUSES["$step_name"]="FAIL"
    STEP_EXIT_CODES["$step_name"]="$overall_exit"
    echo -e "  ${C_RED}Overall: FAIL | Duration: ${STEP_DURATIONS[$step_name]}${C_RESET}"
  fi

  return "$overall_exit"
}

# ── Step 5a: Shell Lint & Offline Bash Regression ────────────────────────────
# Maps to: shell-lint: job in ci.yml
step_shell_lint() {
  step_header "Shell Lint & Bash Regression"
  local step_name="shell_lint"

  if ! should_run_step "$step_name"; then
    echo -e "  ${C_YELLOW}Skipped (does not match TARGET=${TARGET})${C_RESET}"
    STEP_STATUSES["$step_name"]="SKIP"
    STEP_EXIT_CODES["$step_name"]=0
    STEP_DURATIONS["$step_name"]="-"
    return 0
  fi

  STEP_STARTS["$step_name"]=$(now_ms)
  local overall_exit=0

  echo -e "  ${C_BOLD}[shell] Checking shell syntax (bash -n)...${C_RESET}"
  if ! run_step "${step_name}_bash_n" bash -c 'files=$(find tests scripts catalyst-docker -name "*.sh" -not -path "*/node_modules/*" | sort); for f in $files install.sh fix-containerd-events.sh dev.sh dev_run.sh; do bash -n "$f" || exit 1; done'; then
    overall_exit=1
  fi

  if [[ "$overall_exit" -eq 0 ]]; then
    echo -e "  ${C_BOLD}[shell] Running shellcheck...${C_RESET}"
    if ! run_step "${step_name}_shellcheck" bash -c 'files=$(find tests scripts catalyst-docker -name "*.sh" -not -path "*/node_modules/*" | sort); if command -v shellcheck >/dev/null 2>&1; then shellcheck -S warning -x $files install.sh fix-containerd-events.sh dev.sh dev_run.sh; else echo "shellcheck not installed - skipped"; fi'; then
      overall_exit=1
    fi
  fi

  if [[ "$overall_exit" -eq 0 ]]; then
    echo -e "  ${C_BOLD}[shell] Running offline-safe bash regression suites...${C_RESET}"
    if ! run_step "${step_name}_suites" bash -c 'for suite in 28-supply-chain.test.sh 29-docker-port-wiring.test.sh 30-fedora44-openat2.test.sh 32-release-pinning.test.sh; do echo "::group::$suite"; bash "tests/$suite" || exit 1; echo "::endgroup::"; done'; then
      overall_exit=1
    fi
  fi

  local end_ms; end_ms=$(now_ms)
  local delta_ms=$(( end_ms - STEP_STARTS["$step_name"] ))
  STEP_DURATIONS["$step_name"]="$(( delta_ms / 1000 )).$(( (delta_ms % 1000) / 100 ))s"
  if [[ "$overall_exit" -eq 0 ]]; then
    STEP_STATUSES["$step_name"]="PASS"
    STEP_EXIT_CODES["$step_name"]=0
    echo -e "  ${C_GREEN}Overall: PASS | Duration: ${STEP_DURATIONS[$step_name]}${C_RESET}"
  else
    STEP_STATUSES["$step_name"]="FAIL"
    STEP_EXIT_CODES["$step_name"]="$overall_exit"
    echo -e "  ${C_RED}Overall: FAIL | Duration: ${STEP_DURATIONS[$step_name]}${C_RESET}"
  fi
  return "$overall_exit"
}

# ── Step 5b: Browser E2E (Playwright) ─────────────────────────────────────────
# Maps to: playwright: job in ci.yml
step_playwright() {
  step_header "Browser E2E (Playwright)"
  local step_name="playwright"

  if ! should_run_step "$step_name"; then
    echo -e "  ${C_YELLOW}Skipped (does not match TARGET=${TARGET})${C_RESET}"
    STEP_STATUSES["$step_name"]="SKIP"
    STEP_EXIT_CODES["$step_name"]=0
    STEP_DURATIONS["$step_name"]="-"
    return 0
  fi

  STEP_STARTS["$step_name"]=$(now_ms)
  local overall_exit=0

  if [[ "$DRY_RUN" == "1" ]]; then
    echo -e "  ${C_YELLOW}[DRY-RUN]${C_RESET} Would run: pnpm --filter catalyst-frontend exec playwright test"
  elif [[ "$HAS_PNPM" -eq 1 ]]; then
    echo -e "  ${C_BOLD}[pnpm] Building frontend for preview server...${C_RESET}"
    if ! run_step "${step_name}_build" bash -c "pnpm --filter catalyst-frontend run build"; then
      overall_exit=1
    fi
    if [[ "$overall_exit" -eq 0 ]]; then
      echo -e "  ${C_BOLD}[playwright] Running browser E2E...${C_RESET}"
      # Mirrors the playwright: job env in ci.yml — fair mode lifts the
      # per-route login budget for the browser suite (brute-force stays armed).
      if ! run_step "${step_name}_e2e" bash -c "DISABLE_RATE_LIMIT='${DISABLE_RATE_LIMIT:-true}' pnpm --filter catalyst-frontend exec playwright test"; then
        overall_exit=1
      fi
    fi
  fi

  local end_ms; end_ms=$(now_ms)
  local delta_ms=$(( end_ms - STEP_STARTS["$step_name"] ))
  STEP_DURATIONS["$step_name"]="$(( delta_ms / 1000 )).$(( (delta_ms % 1000) / 100 ))s"
  if [[ "$overall_exit" -eq 0 ]]; then
    STEP_STATUSES["$step_name"]="PASS"
    STEP_EXIT_CODES["$step_name"]=0
    echo -e "  ${C_GREEN}Overall: PASS | Duration: ${STEP_DURATIONS[$step_name]}${C_RESET}"
  else
    STEP_STATUSES["$step_name"]="FAIL"
    STEP_EXIT_CODES["$step_name"]="$overall_exit"
    echo -e "  ${C_RED}Overall: FAIL | Duration: ${STEP_DURATIONS[$step_name]}${C_RESET}"
  fi
  return "$overall_exit"
}

# ── Step 5b: Secret Scan ──────────────────────────────────────────────────────
# Maps to: secret-scan: job in ci.yml (gitleaks CLI, pinned binary)
step_secret_scan() {
  step_header "Secret Scan"
  local step_name="secret_scan"

  if ! should_run_step "$step_name"; then
    echo -e "  ${C_YELLOW}Skipped (does not match TARGET=${TARGET})${C_RESET}"
    STEP_STATUSES["$step_name"]="SKIP"
    STEP_EXIT_CODES["$step_name"]=0
    STEP_DURATIONS["$step_name"]="-"
    return 0
  fi

  STEP_STARTS["$step_name"]=$(now_ms)
  local overall_exit=0

  if [[ "$DRY_RUN" == "1" ]]; then
    echo -e "  ${C_YELLOW}[DRY-RUN]${C_RESET} Would run: gitleaks dir . --config .gitleaks.toml --redact --no-banner"
  elif command -v gitleaks >/dev/null 2>&1; then
    echo -e "  ${C_BOLD}[gitleaks] Scanning working tree...${C_RESET}"
    if ! run_step "${step_name}_gitleaks" gitleaks dir . --config .gitleaks.toml --redact --no-banner; then
      overall_exit=1
    fi
  else
    echo -e "  ${C_YELLOW}gitleaks not installed — SKIP (CI installs the pinned 8.30.1 binary)${C_RESET}"
    STEP_STATUSES["$step_name"]="SKIP"
    STEP_EXIT_CODES["$step_name"]=0
    STEP_DURATIONS["$step_name"]="-"
    return 0
  fi

  local end_ms; end_ms=$(now_ms)
  local delta_ms=$(( end_ms - STEP_STARTS["$step_name"] ))
  STEP_DURATIONS["$step_name"]="$(( delta_ms / 1000 )).$(( (delta_ms % 1000) / 100 ))s"
  if [[ "$overall_exit" -eq 0 ]]; then
    STEP_STATUSES["$step_name"]="PASS"
    STEP_EXIT_CODES["$step_name"]=0
    echo -e "  ${C_GREEN}Overall: PASS | Duration: ${STEP_DURATIONS[$step_name]}${C_RESET}"
  else
    STEP_STATUSES["$step_name"]="FAIL"
    STEP_EXIT_CODES["$step_name"]="$overall_exit"
    echo -e "  ${C_RED}Overall: FAIL | Duration: ${STEP_DURATIONS[$step_name]}${C_RESET}"
  fi
  return "$overall_exit"
}

# ── Step 5c: Deploy Verification ──────────────────────────────────────────────
# Maps to: deploy-verify: job in ci.yml — tests/33-deploy-config.test.sh
step_deploy_verify() {
  step_header "Deploy Verification"
  local step_name="deploy_verify"

  if ! should_run_step "$step_name"; then
    echo -e "  ${C_YELLOW}Skipped (does not match TARGET=${TARGET})${C_RESET}"
    STEP_STATUSES["$step_name"]="SKIP"
    STEP_EXIT_CODES["$step_name"]=0
    STEP_DURATIONS["$step_name"]="-"
    return 0
  fi

  STEP_STARTS["$step_name"]=$(now_ms)
  local overall_exit=0
  echo -e "  ${C_BOLD}[deploy] Running deploy/CI regression suite (tests/33)...${C_RESET}"
  if ! run_step "${step_name}_suite" bash tests/33-deploy-config.test.sh; then
    overall_exit=1
  fi
  echo -e "  ${C_BOLD}[deploy] Running host update service suite (tests/35)...${C_RESET}"
  if ! run_step "${step_name}_host_update" bash tests/35-host-update.test.sh; then
    overall_exit=1
  fi

  local end_ms; end_ms=$(now_ms)
  local delta_ms=$(( end_ms - STEP_STARTS["$step_name"] ))
  STEP_DURATIONS["$step_name"]="$(( delta_ms / 1000 )).$(( (delta_ms % 1000) / 100 ))s"
  if [[ "$overall_exit" -eq 0 ]]; then
    STEP_STATUSES["$step_name"]="PASS"
    STEP_EXIT_CODES["$step_name"]=0
    echo -e "  ${C_GREEN}Overall: PASS | Duration: ${STEP_DURATIONS[$step_name]}${C_RESET}"
  else
    STEP_STATUSES["$step_name"]="FAIL"
    STEP_EXIT_CODES["$step_name"]="$overall_exit"
    echo -e "  ${C_RED}Overall: FAIL | Duration: ${STEP_DURATIONS[$step_name]}${C_RESET}"
  fi
  return "$overall_exit"
}

# ── Step 5d: Compose Smoke Test ───────────────────────────────────────────────
# Maps to: compose-smoke: job in ci.yml — tests/34-compose-smoke.test.sh
step_compose_smoke() {
  step_header "Compose Smoke Test"
  local step_name="compose_smoke"

  if ! should_run_step "$step_name"; then
    echo -e "  ${C_YELLOW}Skipped (does not match TARGET=${TARGET})${C_RESET}"
    STEP_STATUSES["$step_name"]="SKIP"
    STEP_EXIT_CODES["$step_name"]=0
    STEP_DURATIONS["$step_name"]="-"
    return 0
  fi

  if [[ "$HAS_DOCKER" -eq 0 && "$DRY_RUN" != "1" ]]; then
    echo -e "  ${C_YELLOW}Docker/Podman not found — SKIP compose smoke test${C_RESET}"
    STEP_STATUSES["$step_name"]="SKIP"
    STEP_EXIT_CODES["$step_name"]=0
    STEP_DURATIONS["$step_name"]="-"
    return 0
  fi

  STEP_STARTS["$step_name"]=$(now_ms)
  local overall_exit=0
  echo -e "  ${C_BOLD}[compose] Building images + asserting health/headers (tests/34)...${C_RESET}"
  if ! run_step "${step_name}_suite" bash tests/34-compose-smoke.test.sh; then
    overall_exit=1
  fi

  local end_ms; end_ms=$(now_ms)
  local delta_ms=$(( end_ms - STEP_STARTS["$step_name"] ))
  STEP_DURATIONS["$step_name"]="$(( delta_ms / 1000 )).$(( (delta_ms % 1000) / 100 ))s"
  if [[ "$overall_exit" -eq 0 ]]; then
    STEP_STATUSES["$step_name"]="PASS"
    STEP_EXIT_CODES["$step_name"]=0
    echo -e "  ${C_GREEN}Overall: PASS | Duration: ${STEP_DURATIONS[$step_name]}${C_RESET}"
  else
    STEP_STATUSES["$step_name"]="FAIL"
    STEP_EXIT_CODES["$step_name"]="$overall_exit"
    echo -e "  ${C_RED}Overall: FAIL | Duration: ${STEP_DURATIONS[$step_name]}${C_RESET}"
  fi
  return "$overall_exit"
}

# ── Step 6: Agent Release Build (push + v* tag only) ───────────────────────────
# Maps to:
#   - agent-release: job in auto-version.yml
#   - cargo build --release (musl targets only)
#   - softprops/action-gh-release@v2 (upload binary + checksum)
# Merged from: agent-release.yml
#
# NOTE: This step is always mocked locally because:
#   - It needs GITHUB_TOKEN to upload release assets
#   - musl cross-compilation requires musl-tools not typically on dev machines
#   - The real workflow runs this in a rust:1.93-bookworm container
step_agent_release() {
  step_header "Agent Release Build"
  local step_name="agent_release"

  if ! should_run_step "$step_name"; then
    echo -e "  ${C_YELLOW}Skipped (does not match TARGET=${TARGET})${C_RESET}"
    STEP_STATUSES["$step_name"]="SKIP"
    STEP_EXIT_CODES["$step_name"]=0
    STEP_DURATIONS["$step_name"]="-"
    return 0
  fi

  # This step only runs on push + v* tag events
  # Maps to: if: startsWith(github.ref, 'refs/tags/v') in ci.yml
  local current_tag
  current_tag=$(git tag --points-at HEAD 2>/dev/null | grep -E '^v' | head -1 || true)
  if [[ -z "$current_tag" ]]; then
    echo -e "  ${C_YELLOW}Skipped (agent release only runs on v* tag pushes)${C_RESET}"
    STEP_STATUSES["$step_name"]="SKIP"
    STEP_EXIT_CODES["$step_name"]=0
    STEP_DURATIONS["$step_name"]="-"
    return 0
  fi

  STEP_STARTS["$step_name"]=$(now_ms)
  local overall_exit=0

  echo -e "  ${C_GREEN}${C_BOLD}Release tag detected: ${current_tag}${C_RESET}"
  echo ""

  # --- Build release binary (gnu target) ---
  # Maps to: cargo build --release --target x86_64-unknown-linux-gnu in ci.yml
  # In GHA this runs in a rust:1.93-bookworm container; locally we do a
  # native release build instead (no cross-compilation).
  if [[ "$HAS_CARGO" -eq 1 ]]; then
    if [[ -n "$RELEASE_CMD" ]]; then
      echo -e "  ${C_BOLD}[cargo] Running custom release command...${C_RESET}"
      if ! run_step "${step_name}_build" bash -c "$RELEASE_CMD"; then
        overall_exit=1
      fi
    elif [[ "$DRY_RUN" == "1" ]]; then
      echo -e "  ${C_YELLOW}[DRY-RUN]${C_RESET} Would run: cargo build --release --manifest-path catalyst-agent/Cargo.toml"
      echo -e "  ${C_YELLOW}[DRY-RUN]${C_RESET} Would generate SHA256 checksum"
      echo -e "  ${C_YELLOW}[DRY-RUN]${C_RESET} Would upload to GitHub Release (needs GITHUB_TOKEN)"
    else
      echo -e "  ${C_BOLD}[cargo] Building agent (release)...${C_RESET}"
      if ! run_step "${step_name}_build" cargo build --release --manifest-path catalyst-agent/Cargo.toml; then
        overall_exit=1
      fi

      # --- Generate SHA256 checksum ---
      # Maps to: sha256sum step in ci.yml agent-release: job
      if [[ "$overall_exit" -eq 0 ]]; then
        local binary_path="catalyst-agent/target/release/catalyst-agent"
        if [[ -f "$binary_path" ]]; then
          echo -e "  ${C_BOLD}[checksum] Generating SHA256...${C_RESET}"
          if ! run_step "${step_name}_sha256" bash -c "sha256sum ${binary_path} > ${binary_path}.sha256 && cat ${binary_path}.sha256"; then
            overall_exit=1
          fi
        fi
      fi

      # --- Upload to GitHub Release ---
      # Maps to: softprops/action-gh-release@v2 in ci.yml agent-release: job
      # Locally this is always a no-op unless GITHUB_TOKEN is set
      if [[ "$overall_exit" -eq 0 ]]; then
        if [[ -n "${GITHUB_TOKEN:-}" ]]; then
          echo -e "  ${C_BOLD}[upload] Uploading to GitHub Release...${C_RESET}"
          # The actual upload is done by the GHA action; locally we just
          # confirm the binary exists and skip the upload
          echo -e "  ${C_YELLOW}  (upload requires GitHub Actions runtime — binary built locally at ${binary_path})${C_RESET}"
        else
          echo -e "  ${C_YELLOW}[upload] Skipped — no GITHUB_TOKEN (binary available at ${binary_path:-target/release/})${C_RESET}"
        fi
      fi
    fi
  else
    echo -e "  ${C_YELLOW}Skipped (cargo not found, TARGET=${TARGET})${C_RESET}"
  fi

  # Aggregate
  local end_ms; end_ms=$(now_ms)
  local delta_ms=$(( end_ms - STEP_STARTS["$step_name"] ))
  STEP_DURATIONS["$step_name"]="$(( delta_ms / 1000 )).$(( (delta_ms % 1000) / 100 ))s"

  if [[ "$overall_exit" -eq 0 ]]; then
    STEP_STATUSES["$step_name"]="PASS"
    STEP_EXIT_CODES["$step_name"]=0
    echo -e "  ${C_GREEN}Overall: PASS | Duration: ${STEP_DURATIONS[$step_name]}${C_RESET}"
  else
    STEP_STATUSES["$step_name"]="FAIL"
    STEP_EXIT_CODES["$step_name"]="$overall_exit"
    echo -e "  ${C_RED}Overall: FAIL | Duration: ${STEP_DURATIONS[$step_name]}${C_RESET}"
  fi

  return "$overall_exit"
}

# ── Step 7: Docker Publish (push only) ─────────────────────────────────────────
# Maps to:
#   - publish-images / merge-images / smoke-test-images / promote-images jobs
#     in auto-version.yml (CI gates run before, via ci.yml workflow_call)
#   - docker/build-push-action (build + push to GHCR)
# Merged from: docker-publish.yml
#
# NOTE: This step is mocked locally because:
#   - It needs GITHUB_TOKEN for GHCR authentication
#   - The real workflow builds via docker/build-push-action on ubuntu-latest
#   - The real workflow only publishes when relevant paths changed
# Locally we simulate the change-detection and show what would be pushed.
step_docker_publish() {
  step_header "Docker Publish"
  local step_name="docker_publish"

  if ! should_run_step "$step_name"; then
    echo -e "  ${C_YELLOW}Skipped (does not match TARGET=${TARGET})${C_RESET}"
    STEP_STATUSES["$step_name"]="SKIP"
    STEP_EXIT_CODES["$step_name"]=0
    STEP_DURATIONS["$step_name"]="-"
    return 0
  fi

  # This step only runs on push events
  # Maps to: if: github.event_name == 'push' in ci.yml
  if [[ "$EVENT" != "push" ]]; then
    echo -e "  ${C_YELLOW}Skipped (docker publish only runs on push events)${C_RESET}"
    STEP_STATUSES["$step_name"]="SKIP"
    STEP_EXIT_CODES["$step_name"]=0
    STEP_DURATIONS["$step_name"]="-"
    return 0
  fi

  STEP_STARTS["$step_name"]=$(now_ms)
  local overall_exit=0

  # Lockstep: any product-surface change publishes BOTH images (same as ci.yml
  # `release` filter). Main-branch GHCR latest is produced by auto-version.yml
  # from the version tag so baked versions match the agent.
  local release_changed=1
  if git diff --quiet HEAD~1 -- \
      catalyst-backend/ catalyst-frontend/ catalyst-agent/ \
      scripts/deploy-agent.sh catalyst-docker/ \
      pnpm-lock.yaml pnpm-workspace.yaml package.json .npmrc 2>/dev/null; then
    release_changed=0
  fi
  local backend_changed=$release_changed
  local frontend_changed=$release_changed

  echo -e "  ${C_BOLD}Change detection (maps to: dorny/paths-filter release in ci.yml):${C_RESET}"
  echo -e "    release (both images): $([ "$release_changed" -eq 1 ] && echo 'CHANGED' || echo 'unchanged')"
  echo ""

  if [[ "$backend_changed" -eq 0 && "$frontend_changed" -eq 0 ]]; then
    echo -e "  ${C_YELLOW}No relevant changes detected — skipping publish.${C_RESET}"
    STEP_STATUSES["$step_name"]="SKIP"
    STEP_EXIT_CODES["$step_name"]=0
    local end_ms; end_ms=$(now_ms)
    STEP_DURATIONS["$step_name"]="$(( end_ms - STEP_STARTS["$step_name"] ))ms"
    echo -e "  ${C_YELLOW}Status: SKIP | Duration: ${STEP_DURATIONS[$step_name]}${C_RESET}"
    return 0
  fi

  # --- Build & Push Docker Images ---
  # Maps to: publish-backend / publish-frontend jobs in ci.yml

  if [[ -n "$DOCKER_CMD" ]]; then
    echo -e "  ${C_BOLD}Running custom docker command...${C_RESET}"
    if ! run_step "${step_name}_custom" bash -c "$DOCKER_CMD"; then
      overall_exit=1
    fi
  elif [[ "$DRY_RUN" == "1" ]]; then
    # Dry-run: just show what would be built
    if [[ "$backend_changed" -eq 1 && ("$TARGET" == "backend" || "$TARGET" == "all") ]]; then
      echo -e "  ${C_YELLOW}[DRY-RUN]${C_RESET} Would build+push: ghcr.io/<owner>/catalyst-backend"
      echo -e "  ${C_YELLOW}[DRY-RUN]${C_RESET}   Dockerfile: catalyst-backend/Dockerfile"
      echo -e "  ${C_YELLOW}[DRY-RUN]${C_RESET}   Tags: sha-<short>, branch, latest (if main), semver (if tag)"
    fi
    if [[ "$frontend_changed" -eq 1 && ("$TARGET" == "frontend" || "$TARGET" == "all") ]]; then
      echo -e "  ${C_YELLOW}[DRY-RUN]${C_RESET} Would build+push: ghcr.io/<owner>/catalyst-frontend"
      echo -e "  ${C_YELLOW}[DRY-RUN]${C_RESET}   Dockerfile: catalyst-frontend/Dockerfile"
      echo -e "  ${C_YELLOW}[DRY-RUN]${C_RESET}   Tags: sha-<short>, branch, latest (if main), semver (if tag)"
    fi
  else
    # Real run — attempt local docker build (no push without GHCR credentials)
    # This is a limited approximation: GHA builds via docker/build-push-action + GHCR push.
    # Locally we just verify the Dockerfile builds.

    if [[ "$HAS_DOCKER" -eq 0 ]]; then
      echo -e "  ${C_YELLOW}Docker/Podman not found — mocking build verification.${C_RESET}"
      echo -e "  ${C_YELLOW}In GHA this step builds and pushes to GHCR.${C_RESET}"
    fi

    if [[ "$backend_changed" -eq 1 && ("$TARGET" == "backend" || "$TARGET" == "all") ]]; then
      if [[ "$HAS_DOCKER" -eq 1 && -f "catalyst-backend/Dockerfile" ]]; then
        echo -e "  ${C_BOLD}[docker] Building backend image (no push)...${C_RESET}"
        local runtime="docker"
        command -v podman &>/dev/null && runtime="podman"
        if ! run_step "${step_name}_backend" $runtime build -f catalyst-backend/Dockerfile -t catalyst-backend:local .; then
          overall_exit=1
        fi
      else
        echo -e "  ${C_YELLOW}[backend] Skipped — no Dockerfile or docker runtime${C_RESET}"
        echo -e "  ${C_YELLOW}  In GHA: docker/build-push-action builds and pushes to ghcr.io/<owner>/catalyst-backend${C_RESET}"
      fi
    fi

    if [[ "$frontend_changed" -eq 1 && ("$TARGET" == "frontend" || "$TARGET" == "all") && "$overall_exit" -eq 0 ]]; then
      if [[ "$HAS_DOCKER" -eq 1 && -f "catalyst-frontend/Dockerfile" ]]; then
        echo -e "  ${C_BOLD}[docker] Building frontend image (no push)...${C_RESET}"
        local runtime="docker"
        command -v podman &>/dev/null && runtime="podman"
        if ! run_step "${step_name}_frontend" $runtime build -f catalyst-frontend/Dockerfile -t catalyst-frontend:local .; then
          overall_exit=1
        fi
      else
        echo -e "  ${C_YELLOW}[frontend] Skipped — no Dockerfile or docker runtime${C_RESET}"
        echo -e "  ${C_YELLOW}  In GHA: docker/build-push-action builds and pushes to ghcr.io/<owner>/catalyst-frontend${C_RESET}"
      fi
    fi
  fi

  # Aggregate
  local end_ms; end_ms=$(now_ms)
  local delta_ms=$(( end_ms - STEP_STARTS["$step_name"] ))
  STEP_DURATIONS["$step_name"]="$(( delta_ms / 1000 )).$(( (delta_ms % 1000) / 100 ))s"

  if [[ "$overall_exit" -eq 0 ]]; then
    STEP_STATUSES["$step_name"]="PASS"
    STEP_EXIT_CODES["$step_name"]=0
    echo -e "  ${C_GREEN}Overall: PASS | Duration: ${STEP_DURATIONS[$step_name]}${C_RESET}"
  else
    STEP_STATUSES["$step_name"]="FAIL"
    STEP_EXIT_CODES["$step_name"]="$overall_exit"
    echo -e "  ${C_RED}Overall: FAIL | Duration: ${STEP_DURATIONS[$step_name]}${C_RESET}"
  fi

  return "$overall_exit"
}

# ╔══════════════════════════════════════════════════════════════════════════════╗
# ║  DOCKER MODE                                                                 ║
# ╚══════════════════════════════════════════════════════════════════════════════╝

# Run the entire pipeline inside a Docker container that approximates ubuntu-latest
# Maps to: runs-on: ubuntu-latest + container: node:22-alpine in GHA

run_in_docker() {
  # Choose container runtime — prefer docker, fall back to podman
  local runtime
  if command -v docker &>/dev/null; then
    runtime="docker"
  elif command -v podman &>/dev/null; then
    runtime="podman"
  else
    echo -e "${C_RED}ERROR: USE_DOCKER=1 but neither docker nor podman found.${C_RESET}"
    exit 1
  fi

  # Build a Dockerfile that approximates the CI runner with pinned Node, Rust
  # and pnpm 12.29.0. Uses official pinned images (no curl | sh installs) and
  # installs bash — the old node:22-alpine image had no bash, so
  # `bash /workspace/run-workflow.sh` failed immediately (audit B2).
  # Maps to: the container: and runs-on: directives in GHA
  local dockerfile_dir; dockerfile_dir=$(mktemp -d)
  cat > "${dockerfile_dir}/Dockerfile" <<'DOCKERFILE'
# Emulates ubuntu-latest runner with Node + Cargo
# Maps to: runs-on: ubuntu-latest + container: in GHA
FROM rust:1.95.0-bookworm@sha256:6258907abe69656e41cd992e0b705cdcfabcbbe3db374f92ed2d47121282d4a1 AS rust
FROM node:22-bookworm@sha256:a9d1a8d55c021ed343f07bf360b214da01a663c00e1ea1ab925e64b296611a31

# bash (run-workflow.sh invokes bash), build tools, git, curl, OpenSSL,
# unzip for protoc. Rust toolchain binaries come from the official pinned
# rust image (includes rustfmt + clippy); no unverified rustup shell pipe.
RUN apt-get update && apt-get install -y --no-install-recommends \
      bash ca-certificates curl git build-essential pkg-config libssl-dev unzip \
    && rm -rf /var/lib/apt/lists/*
COPY --from=rust /usr/local/cargo /usr/local/cargo
COPY --from=rust /usr/local/rustup /usr/local/rustup
ENV RUSTUP_HOME=/usr/local/rustup \
    CARGO_HOME=/usr/local/cargo \
    PATH=/usr/local/cargo/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin

# Pinned pnpm matching the workflow pin.
RUN corepack enable && corepack prepare pnpm@12.29.0 --activate

WORKDIR /workspace
DOCKERFILE

  local image_tag="catalyst-ci-local:latest"

  echo -e "${C_CYAN}${C_BOLD}Building Docker image: ${image_tag}...${C_RESET}"
  echo -e "  (This is slow on first run; subsequent runs use the cache.)"
  $runtime build -t "$image_tag" "${dockerfile_dir}"

  echo -e "${C_CYAN}${C_BOLD}Running pipeline in container...${C_RESET}"

  # Pass through all config env vars and mount the repo
  # Maps to: GHA's workspace mount + env: passthrough
  $runtime run --rm \
    -e EVENT="${EVENT}" \
    -e DRY_RUN="${DRY_RUN}" \
    -e FAIL_FAST="${FAIL_FAST}" \
    -e TARGET="${TARGET}" \
    -e USE_DOCKER=0 \
    -e INSTALL_CMD="${INSTALL_CMD}" \
    -e LINT_CMD="${LINT_CMD}" \
    -e TEST_CMD="${TEST_CMD}" \
    -e RELEASE_CMD="${RELEASE_CMD}" \
    -e DOCKER_CMD="${DOCKER_CMD}" \
    -v "$(pwd):/workspace:Z" \
    -w /workspace \
    "$image_tag" \
    bash /workspace/run-workflow.sh

  local exit_code=$?
  rm -rf "${dockerfile_dir}"
  exit "$exit_code"
}

# ╔══════════════════════════════════════════════════════════════════════════════╗
# ║  SUMMARY TABLE                                                               ║
# ╚══════════════════════════════════════════════════════════════════════════════╝

print_summary() {
  echo ""
  echo -e "${C_CYAN}${C_BOLD}══════════════════════════════════════════════════════════════════════${C_RESET}"
  echo -e "${C_CYAN}${C_BOLD}  CI/CD SUMMARY${C_RESET}"
  echo -e "${C_CYAN}${C_BOLD}══════════════════════════════════════════════════════════════════════${C_RESET}"
  echo -e "${C_BOLD}  Event: ${EVENT}  |  Target: ${TARGET}  |  Dry-run: ${DRY_RUN}${C_RESET}"
  echo ""
  echo -e "  ${C_BOLD}$(printf '%-40s' 'Step')  $(printf '%-10s' 'Status')  $(printf '%-10s' 'Exit')  Duration${C_RESET}"
  echo -e "  $(printf '%-.40s' "$(printf '%0.s─' {1..40})")  $(printf '%-.10s' "$(printf '%0.s─' {1..10})")  $(printf '%-.10s' "$(printf '%0.s─' {1..10})")  $(printf '%-.12s' "$(printf '%0.s─' {1..12})")"

  local any_fail=0
  for entry in "${STEPS[@]}"; do
    local fn="${entry%%:*}"
    local display="${entry##*:}"
    local status="${STEP_STATUSES[$fn]:-???}"
    local exit_code="${STEP_EXIT_CODES[$fn]:--}"
    local duration="${STEP_DURATIONS[$fn]:--}"

    local color="$C_RESET"
    case "$status" in
      PASS)   color="$C_GREEN" ;;
      FAIL)   color="$C_RED"; any_fail=1 ;;
      SKIP)   color="$C_YELLOW" ;;
      SKIPPED) color="$C_YELLOW"; status="SKIP" ;;
    esac

    echo -e "  $(printf '%-40s' "$display")  ${color}$(printf '%-10s' "$status")${C_RESET}  $(printf '%-10s' "$exit_code")  ${duration}"
  done

  echo -e "  $(printf '%-.40s' "$(printf '%0.s─' {1..40})")  $(printf '%-.10s' "$(printf '%0.s─' {1..10})")  $(printf '%-.10s' "$(printf '%0.s─' {1..10})")  $(printf '%-.12s' "$(printf '%0.s─' {1..12})")"
  echo ""

  if [[ "$any_fail" -eq 1 ]]; then
    echo -e "  ${C_RED}${C_BOLD}RESULT: FAILURE — one or more steps failed${C_RESET}"
  else
    echo -e "  ${C_GREEN}${C_BOLD}RESULT: SUCCESS — all steps passed${C_RESET}"
  fi

  echo -e "${C_CYAN}${C_BOLD}══════════════════════════════════════════════════════════════════════${C_RESET}"
  echo ""
}

# ╔══════════════════════════════════════════════════════════════════════════════╗
# ║  MAIN ORCHESTRATOR                                                           ║
# ╚══════════════════════════════════════════════════════════════════════════════╝

main() {
  # --- Validate EVENT ---
  # Maps to: on: [push, pull_request] — only these two triggers are emulated
  case "$EVENT" in
    push|pull_request) ;;
    *)
      echo -e "${C_RED}ERROR: EVENT must be 'push' or 'pull_request', got '${EVENT}'${C_RESET}"
      echo -e "  Usage: EVENT=push ./run-workflow.sh"
      exit 1
      ;;
  esac

  # --- Docker delegation ---
  # If USE_DOCKER=1, build an ubuntu-latest-like container and re-invoke
  # Maps to: runs-on: ubuntu-latest in GHA
  if [[ "$USE_DOCKER" == "1" ]]; then
    run_in_docker
    return $?
  fi

  # --- Register steps based on EVENT ---
  register_steps

  # --- --list-steps: print the step list without executing (parity test) ---
  if [[ "$LIST_STEPS" == "1" ]]; then
    for entry in "${STEPS[@]}"; do
      printf '%s\n' "$entry"
    done
    exit 0
  fi

  # --- Print banner ---
  echo -e "${C_CYAN}${C_BOLD}"
  echo "  ╔═══════════════════════════════════════════════════════════════╗"
  echo "  ║  Catalyst CI/CD — Local GitHub Actions Emulator              ║"
  echo "  ║  Event: ${EVENT}                                           "
  echo "  ║  Target: ${TARGET}                                          "
  echo "  ╚═══════════════════════════════════════════════════════════════╝"
  echo -e "${C_RESET}"

  if [[ "$DRY_RUN" == "1" ]]; then
    echo -e "${C_YELLOW}  ⚠  DRY-RUN MODE — no commands will execute${C_RESET}"
    echo ""
  fi

  # --- Execute steps sequentially ---
  # Maps to: GHA runs steps in order within a job; fail-fast = set -e behavior
  local pipeline_exit=0
  for entry in "${STEPS[@]}"; do
    local fn="${entry%%:*}"
    local display="${entry##*:}"

    # Call the step function
    # Each step manages its own isolation — a failure sets status but
    # we decide here whether to continue based on FAIL_FAST
    if ! "step_${fn}"; then
      pipeline_exit=1
      if [[ "$FAIL_FAST" == "1" ]]; then
        echo -e "\n${C_RED}${C_BOLD}FAIL-FAST: Stopping pipeline on first failure${C_RESET}"
        echo -e "${C_RED}  Failed step: ${display}${C_RESET}"
        # Mark remaining steps as skipped
        local found_fail=0
        for later in "${STEPS[@]}"; do
          local later_fn="${later%%:*}"
          if [[ "$found_fail" -eq 1 ]]; then
            STEP_STATUSES["$later_fn"]="SKIP"
            STEP_EXIT_CODES["$later_fn"]="-"
            STEP_DURATIONS["$later_fn"]="-"
          fi
          [[ "$later_fn" == "$fn" ]] && found_fail=1
        done
        break
      fi
    fi
  done

  # --- Print summary ---
  print_summary

  exit "$pipeline_exit"
}

main "$@"
