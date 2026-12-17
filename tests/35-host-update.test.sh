#!/usr/bin/env bash
# Host update service behaviour with fake docker/curl, run in a user namespace
# so test-owned files appear root-owned (plan §14 tests).
set -uo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SVC="$ROOT/catalyst-docker/host-update/catalyst-update-service.sh"
PASS=0; FAIL=0
pass() { echo "  PASS: $1"; PASS=$((PASS+1)); }
fail() { echo "  FAIL: $1"; FAIL=$((FAIL+1)); }

if ! unshare -r true 2>/dev/null; then echo "skip: user namespaces unavailable"; exit 0; fi

setup() { # setup <installed> <latest> <published-iso> [health-version]
    T="$(mktemp -d)"; chmod 755 "$T"
    mkdir -p "$T/stack" "$T/state" "$T/bin"; chmod 755 "$T/stack" "$T/state" "$T/bin"
    EXTRA_RELEASE_JSON=""
    for extra in "${EXTRA_RELEASES[@]:-}"; do
        [[ -n "$extra" ]] || continue
        er_tag="${extra%%|*}"
        er_pub="${extra#*|}"
        EXTRA_RELEASE_JSON+=",
  {
    \"tag_name\": \"${er_tag}\",
    \"draft\": false,
    \"prerelease\": false,
    \"published_at\": \"${er_pub}\"
  }"
    done
    EXTRA_RELEASES=()
    printf 'CATALYST_INSTALL_VERSION=v%s\nPOSTGRES_USER=c\n' "$1" > "$T/stack/.env"; chmod 600 "$T/stack/.env"
    echo 'services: {}' > "$T/stack/docker-compose.yml"
    cat > "$T/stack/update.sh" <<'U'
#!/usr/bin/env bash
[[ -n "${FAKE_UPDATE_FAIL:-}" ]] && exit 1
sed -i "s/^CATALYST_INSTALL_VERSION=.*/CATALYST_INSTALL_VERSION=$2/" "$4/.env"
echo changed > "$4/changed-by-update"
U
    if [[ -n "${4:-}" ]]; then
        health_version_cmd="printf '%s' '$4'"
    else
        health_version_cmd="sed -n 's/^CATALYST_INSTALL_VERSION=v//p' '$T/stack/.env' 2>/dev/null"
    fi
    cat > "$T/bin/docker" <<D
#!/usr/bin/env bash
case "\$*" in
  "compose version") exit 0 ;;
  *" pull") [[ -n "\${FAKE_PULL_FAIL:-}" ]] && exit 1; exit 0 ;;
  *"pg_dump"*) echo "-- dump" ;;
  "inspect -f"*) echo "v\${INSPECT_VERSION:-}" ;;
  *" ps -q backend") echo abc123 ;;
  *"exec -T backend"*) printf '{"status":"ok","version":"%s"}' "\$(${health_version_cmd})" ;;
  *) exit 0 ;;
esac
D
    cat > "$T/bin/curl" <<C
#!/usr/bin/env bash
cat <<J
[
  {
    "tag_name": "v$2",
    "draft": false,
    "prerelease": false,
    "published_at": "$3"
  }${EXTRA_RELEASE_JSON}
]
J
C
    chmod 755 "$T/stack/update.sh" "$T/bin/"*; chmod 644 "$T/stack/docker-compose.yml"
}

run() { # run <mode> [request]  -> stdout of service
    printf '%s\n' "${2:-}" | unshare -r env PATH="$T/bin:$PATH" \
        CATALYST_COMPOSE_DIR="$T/stack" CATALYST_COMPOSE_FILES="$T/stack/docker-compose.yml" \
        CATALYST_UPDATE_STATE_DIR="$T/state" CATALYST_UPDATE_PUBLIC_DIR="$T/none" \
        CATALYST_UPDATE_TRUST_ANCHOR="$T" CATALYST_UPDATE_HEALTH_TIMEOUT_SECONDS=4 \
        CATALYST_UPDATE_VERIFY_ATTESTATION="${ATTEST:-0}" CATALYST_UPDATE_COOLDOWN_SECONDS="${COOLDOWN:-0}" \
        CATALYST_UPDATE_GH_BIN=/nonexistent/gh INSPECT_VERSION="${INSPECT_VERSION:-}" FAKE_PULL_FAIL="${FAKE_PULL_FAIL:-}" FAKE_UPDATE_FAIL="${FAKE_UPDATE_FAIL:-}" \
        bash "$SVC" "$1" 2>&1
}
old() { date -u -d '-3 days' +%Y-%m-%dT%H:%M:%SZ; }
new() { date -u -d '-1 hour' +%Y-%m-%dT%H:%M:%SZ; }
has() { [[ "$1" == *"$2"* ]] && pass "$3" || { fail "$3"; echo "    got: $1"; }; }

echo "host-update service"
EXTRA_RELEASES=()
setup 1.0.0 1.0.1 "$(old)"
for bad in '{"action":"update","release":"v0.1.0"}' '{"action":"update","x":1}' '{"action":"rm"}' '{"action":"update","level":"wild"}' '{"action":"update","level":"minor","x":1}'; do
    has "$(run --serve "$bad")" '"failed"' "rejects request $bad"
done
has "$(run --serve "$(head -c 2000 /dev/zero | tr '\0' a)")" 'too large' "rejects >1 KiB request"
[[ ! -e "$T/stack/changed-by-update" ]] && pass "rejected requests change nothing" || fail "rejected requests change nothing"

# The real backend client sends one line and keeps the connection open while it
# waits for frames; --serve must answer on the newline, not wait for EOF.
setup 1.0.0 1.0.1 "$(old)"
fifo="$T/req.fifo"; mkfifo "$fifo"
( exec 3>"$fifo"; printf '{"action":"status"}\n' >&3; sleep 8 ) &
writer=$!
out="$(unshare -r env PATH="$T/bin:$PATH" \
    CATALYST_COMPOSE_DIR="$T/stack" CATALYST_COMPOSE_FILES="$T/stack/docker-compose.yml" \
    CATALYST_UPDATE_STATE_DIR="$T/state" CATALYST_UPDATE_PUBLIC_DIR="$T/none" \
    CATALYST_UPDATE_TRUST_ANCHOR="$T" \
    bash "$SVC" --serve < "$fifo" 2>&1)"
kill "$writer" 2>/dev/null; wait "$writer" 2>/dev/null
has "$out" '"status":"state"' "answers a request on a still-open connection"

out="$(run --serve '{"action":"update"}')"
has "$out" '"completed"' "socket update completes"
has "$out" '"target":"1.0.1"' "host chose the target"
has "$(cat "$T/state/state.json")" '"trigger":"socket"' "state records socket trigger"
ls "$T/state/backups/"*/postgres.sql >/dev/null 2>&1 && pass "one pre-update dump in state dir" || fail "one pre-update dump in state dir"
has "$(run --serve '{"action":"update"}')" 'up-to-date' "second run is up-to-date"
pub="$(run --status)"
[[ "$pub" != *"/state/backups/"* ]] && pass "public status hides backup paths" || fail "public status hides backup paths"

setup 1.0.0 1.0.1 "$(new)"
has "$(run --apply)" '' "timer run exits"
has "$(cat "$T/state/state.json")" '"reason":"soak"' "timer defers a release younger than the soak"
has "$(run --serve '{"action":"update"}')" '"completed"' "manual trigger bypasses the soak"

setup 1.4.0 2.0.0 "$(old)"
has "$(run --serve '{"action":"update"}')" '"deferred"' "socket refuses a major bump without opt-in"

setup 1.5.0 1.4.0 "$(old)"
has "$(run --serve '{"action":"update"}')" 'up-to-date' "never downgrades"

setup 1.0.0 1.0.1 "$(old)" 99.0.0
out="$(run --serve '{"action":"update"}')"
has "$out" '"failureStage":"health"' "health reporting another version fails the run"

setup 1.0.0 1.0.1 "$(old)"
out="$(FAKE_PULL_FAIL=1 run --serve '{"action":"update"}')"
has "$out" '"failureStage":"pull"' "pull failure is reported"
[[ ! -e "$T/stack/changed-by-update" ]] && grep -q 'v1.0.0' "$T/stack/.env" \
    && pass "pull failure restores files and pins" || fail "pull failure restores files and pins"
[[ "$out" != *"/state/update.log"*"error"* ]] && pass "failure frame has no raw output" || fail "failure frame has no raw output"

setup 1.0.0 1.0.1 "$(old)"
chmod 666 "$T/stack/docker-compose.yml"
has "$(run --serve '{"action":"update"}')" 'group/world-writable' "refuses a world-writable compose file"

setup 1.0.0 1.0.1 "$(old)"
( exec 9>"$T/state/update.lock"; unshare -r true; flock 9; \
  has "$(run --serve '{"action":"update"}')" '"busy"' "concurrent run reports busy" )
COOLDOWN=600 run --serve '{"action":"update"}' >/dev/null
setup 1.0.0 1.0.2 "$(old)"; echo "$(date +%s)" > "$T/state/last-attempt"
has "$(COOLDOWN=600 run --serve '{"action":"update"}')" '"busy"' "cooldown rate-limits socket updates"

setup 1.0.0 1.0.1 "$(old)"
has "$(ATTEST=1 run --serve '{"action":"update"}')" 'gh is not installed' "required attestation without gh fails clearly"
has "$(ATTEST=auto run --serve '{"action":"update"}')" '"completed"' "auto attestation without gh falls back to checksums"

setup 1.0.0 1.0.1 "$(old)"
sed -i 's/^CATALYST_INSTALL_VERSION=.*/CATALYST_INSTALL_VERSION=/' "$T/stack/.env"
has "$(INSPECT_VERSION=1.0.0 run --serve '{"action":"update"}')" '"target":"1.0.1"' "empty pin falls back to the image label"

# ── update levels (patch / minor / major) ──────────────────────────────────
EXTRA_RELEASES=("v1.0.1|$(old)" "v1.1.0|$(old)")
setup 1.0.0 2.0.0 "$(old)"
out="$(run --serve '{"action":"update","level":"patch"}')"
has "$out" '"target":"1.0.1"' "patch level picks the newest release on the current minor line"
has "$out" '"completed"' "patch level update completes"

EXTRA_RELEASES=("v1.0.1|$(old)" "v1.1.0|$(old)")
setup 1.0.0 2.0.0 "$(old)"
out="$(run --serve '{"action":"update","level":"minor"}')"
has "$out" '"target":"1.1.0"' "minor level picks the newest release in the current major line"
has "$out" '"completed"' "minor level update completes"

EXTRA_RELEASES=("v1.0.1|$(old)" "v1.1.0|$(old)")
setup 1.0.0 2.0.0 "$(old)"
out="$(run --serve '{"action":"update","level":"major"}')"
has "$out" '"target":"2.0.0"' "explicit major level is the admin opt-in for a major upgrade"
has "$out" '"completed"' "major level update completes"

setup 1.0.0 1.1.0 "$(old)"
has "$(run --serve '{"action":"update","level":"patch"}')" 'latest patch release' \
    "patch level reports up-to-date when no newer patch exists"
setup 1.0.0 2.0.0 "$(old)"
has "$(run --serve '{"action":"update","level":"minor"}')" '1.x line' \
    "minor level reports up-to-date when no newer release exists in the major line"

# GitHub sometimes answers with minified one-line JSON instead of the usual
# pretty-printed document; the parser must not depend on line breaks.
setup 1.0.0 1.0.1 "$(old)"
cat > "$T/bin/curl" <<C
#!/usr/bin/env bash
printf '%s\n' '[{"tag_name":"v9.9.9","draft":true,"immutable":false,"prerelease":false,"published_at":"$(old)","assets":[]},{"tag_name":"v8.8.8","draft":false,"immutable":false,"prerelease":true,"published_at":"$(old)","assets":[]},{"tag_name":"v1.0.1","draft":false,"immutable":false,"prerelease":false,"published_at":"$(old)","assets":[]}]'
C
chmod 755 "$T/bin/curl"
out="$(run --serve '{"action":"update"}')"
has "$out" '"target":"1.0.1"' "minified release JSON ignores drafts/prereleases"
has "$out" '"completed"' "minified release JSON update completes"

echo "host-update: ${PASS} passed, ${FAIL} failed"
[[ "$FAIL" -eq 0 ]]
