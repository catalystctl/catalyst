#!/bin/bash

# Catalyst E2E Test Suite - Master Test Runner
# Runs all test suites in order and generates report

set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
export CATALYST_REPO_ROOT="${CATALYST_REPO_ROOT:-$REPO_ROOT}"
export BACKEND_DIR="${BACKEND_DIR:-$CATALYST_REPO_ROOT/catalyst-backend}"
export AGENT_DIR="${AGENT_DIR:-$CATALYST_REPO_ROOT/catalyst-agent}"
cd "$SCRIPT_DIR" || exit 1

# Load configuration
# Preserve BACKEND_URL if already set (for Docker test runs)
_preserved_backend_url="${BACKEND_URL:-}"
_preserved_backend_ws_url="${BACKEND_WS_URL:-}"
source config.env
source lib/utils.sh
# Restore BACKEND_URL if it was set before sourcing config.env
if [ -n "$_preserved_backend_url" ]; then
    export BACKEND_URL="$_preserved_backend_url"
fi
if [ -n "$_preserved_backend_ws_url" ]; then
    export BACKEND_WS_URL="$_preserved_backend_ws_url"
fi

# Test suites in execution order
TEST_SUITES=(
    "01-auth.test.sh"
    "02-templates.test.sh"
    "03-nodes.test.sh"
    "04-servers.test.sh"
    "05-permissions.test.sh"
    "06-websocket.test.sh"
    "08-container-lifecycle.test.sh"
    "10-full-workflow.test.sh"
    "31-cpu-affinity.test.sh"
)

# Optional override for self-tests / targeted runs: space-separated suite names.
if [ -n "${CATALYST_TEST_SUITES_OVERRIDE:-}" ]; then
    read -r -a TEST_SUITES <<< "$CATALYST_TEST_SUITES_OVERRIDE"
fi

# Results tracking
PASSED_SUITES=0
FAILED_SUITES=0
SKIPPED_SUITES=0
declare -a FAILED_SUITE_NAMES

# Parse arguments
RUN_SPECIFIC=""
STOP_ON_FAILURE=false
VERBOSE=false

while [[ $# -gt 0 ]]; do
    case $1 in
        --suite)
            RUN_SPECIFIC="$2"
            shift 2
            ;;
        --stop-on-failure)
            STOP_ON_FAILURE=true
            shift
            ;;
        --verbose)
            VERBOSE=true
            shift
            ;;
        --help)
            echo "Usage: $0 [OPTIONS]"
            echo ""
            echo "Options:"
            echo "  --suite <name>        Run specific test suite"
            echo "  --stop-on-failure     Stop on first failure"
            echo "  --verbose             Show detailed output"
            echo "  --help                Show this help"
            echo ""
            echo "Available test suites:"
            for suite in "${TEST_SUITES[@]}"; do
                echo "  - $suite"
            done
            exit 0
            ;;
        *)
            echo "Unknown option: $1"
            exit 1
            ;;
    esac
done

# --suite may name a suite outside the default list (e.g. an adopted
# stack/agent suite); run just that file.
if [ -n "$RUN_SPECIFIC" ] && [[ ! " ${TEST_SUITES[*]} " =~ " ${RUN_SPECIFIC} " ]]; then
    TEST_SUITES=("$RUN_SPECIFIC")
fi
TOTAL_SUITES=${#TEST_SUITES[@]}

# Print header
echo ""
echo -e "${BOLD}${CYAN}╔════════════════════════════════════════════════════════════╗${NC}"
echo -e "${BOLD}${CYAN}║                                                            ║${NC}"
echo -e "${BOLD}${CYAN}║          CATALYST E2E TEST SUITE - COMPREHENSIVE               ║${NC}"
echo -e "${BOLD}${CYAN}║                                                            ║${NC}"
echo -e "${BOLD}${CYAN}╚════════════════════════════════════════════════════════════╝${NC}"
echo ""
log_info "Test execution started at $(date)"
log_info "Backend URL: $BACKEND_URL"
log_info "Log directory: $TEST_LOG_DIR"
echo ""

# Pre-flight checks
log_section "Pre-flight Checks"

log_info "Checking dependencies..."
command -v curl >/dev/null 2>&1 || { log_error "curl not found"; exit 1; }
command -v jq >/dev/null 2>&1 || { log_error "jq not found"; exit 1; }
command -v docker >/dev/null 2>&1 || { log_error "docker not found"; exit 1; }
log_success "Dependencies OK"

log_info "Checking backend service..."
if [ "${DOCKER_E2E_MODE:-}" = "true" ]; then
    log_info "Docker E2E mode — skipping backend start (already running in container)"
else
    if ! wait_for_service "${BACKEND_URL}/health" 10; then
        log_warn "Backend not running, attempting to start..."
        start_backend_test_mode
    fi
fi
log_success "Backend is ready"

log_info "Checking database..."
if [ "${DOCKER_E2E_MODE:-}" = "true" ]; then
    log_info "Docker E2E mode — skipping local DB check (migrations already ran)"
else
    cd "$BACKEND_DIR" || { log_error "backend directory not found: $BACKEND_DIR"; exit 1; }
    if ! pnpm run db:push > /dev/null 2>&1; then
        log_error "Database connection failed"
        exit 1
    fi
fi
log_success "Database is ready"

# Prepare test environment
log_info "Preparing test environment..."
if [ "${DOCKER_E2E_MODE:-}" = "true" ]; then
    log_info "Docker E2E mode — skipping DB reset (already seeded)"
else
    reset_test_database
fi
log_success "Test environment ready"

# Run test suites
log_section "Running Test Suites"

for suite in "${TEST_SUITES[@]}"; do
    # Skip if running specific suite
    if [ -n "$RUN_SPECIFIC" ] && [ "$suite" != "$RUN_SPECIFIC" ]; then
        continue
    fi
    
    # Check if test file exists
    if [ ! -f "$suite" ]; then
        log_warn "Test suite not found: $suite (skipping)"
        SKIPPED_SUITES=$((SKIPPED_SUITES + 1))
        continue
    fi
    
    echo ""
    echo -e "${BOLD}${MAGENTA}┌────────────────────────────────────────────────────────┐${NC}"
    echo -e "${BOLD}${MAGENTA}│  Running: $suite${NC}"
    echo -e "${BOLD}${MAGENTA}└────────────────────────────────────────────────────────┘${NC}"
    echo ""
    
    # Run the test suite
    start_time=$(date +%s)
    
    # Capture the exit code without aborting the runner so failed suites are
    # counted and the final report is always printed.
    if $VERBOSE; then
        if bash "$suite"; then result=0; else result=$?; fi
    else
        if bash "$suite" > "${TEST_LOG_DIR}/${suite}.log" 2>&1; then result=0; else result=$?; fi
    fi
    
    end_time=$(date +%s)
    duration=$((end_time - start_time))
    
    # Track results
    if [ $result -eq 0 ]; then
        PASSED_SUITES=$((PASSED_SUITES + 1))
        echo -e "${GREEN}✓ PASSED${NC} ${suite} (${duration}s)"
    else
        FAILED_SUITES=$((FAILED_SUITES + 1))
        FAILED_SUITE_NAMES+=("$suite")
        echo -e "${RED}✗ FAILED${NC} ${suite} (${duration}s)"
        
        if ! $VERBOSE; then
            echo -e "${YELLOW}  Log: ${TEST_LOG_DIR}/${suite}.log${NC}"
        fi
        
        if $STOP_ON_FAILURE; then
            log_error "Stopping due to failure (--stop-on-failure)"
            break
        fi
    fi
done

# Print final report
echo ""
log_section "Test Execution Complete"

echo ""
echo -e "${BOLD}${CYAN}╔════════════════════════════════════════════════════════════╗${NC}"
echo -e "${BOLD}${CYAN}║                    FINAL REPORT                            ║${NC}"
echo -e "${BOLD}${CYAN}╚════════════════════════════════════════════════════════════╝${NC}"
echo ""
echo -e "  Total Suites:   ${BOLD}$TOTAL_SUITES${NC}"
echo -e "  ${GREEN}Passed:         $PASSED_SUITES${NC}"
echo -e "  ${RED}Failed:         $FAILED_SUITES${NC}"
echo -e "  ${YELLOW}Skipped:        $SKIPPED_SUITES${NC}"
echo ""

if [ $FAILED_SUITES -gt 0 ]; then
    echo -e "${RED}Failed Test Suites:${NC}"
    for failed_suite in "${FAILED_SUITE_NAMES[@]}"; do
        echo -e "  ${RED}✗${NC} $failed_suite"
        echo -e "    Log: ${TEST_LOG_DIR}/${failed_suite}.log"
    done
    echo ""
fi

echo -e "Test logs saved to: ${TEST_LOG_DIR}"
echo -e "Execution time: $(date)"
echo ""

# Exit with appropriate code
if [ $FAILED_SUITES -eq 0 ]; then
    echo -e "${BOLD}${GREEN}╔════════════════════════════════════════════════════════════╗${NC}"
    echo -e "${BOLD}${GREEN}║               ✓ ALL TESTS PASSED                           ║${NC}"
    echo -e "${BOLD}${GREEN}╚════════════════════════════════════════════════════════════╝${NC}"
    exit 0
else
    echo -e "${BOLD}${RED}╔════════════════════════════════════════════════════════════╗${NC}"
    echo -e "${BOLD}${RED}║               ✗ SOME TESTS FAILED                          ║${NC}"
    echo -e "${BOLD}${RED}╚════════════════════════════════════════════════════════════╝${NC}"
    exit 1
fi
