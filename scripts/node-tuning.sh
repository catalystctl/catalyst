#!/bin/bash
# Catalyst Node Tuning Script
# Applies sysctl, conntrack, loop device, and systemd overrides.
# Idempotent and safe to re-run.

set -euo pipefail

if [[ "${EUID}" -ne 0 ]]; then
  echo "[catalyst-tune] ERROR: must be run as root (EUID=${EUID})." >&2
  exit 1
fi

SYSCTL_CONF="/etc/sysctl.d/99-catalyst.conf"
MODPROBE_LOOP="/etc/modprobe.d/loop.conf"
MODPROBE_CONNTRACK="/etc/modprobe.d/catalyst.conf"
SERVICE_OVERRIDE_DIR="/etc/systemd/system/catalyst-agent.service.d"
SERVICE_OVERRIDE="${SERVICE_OVERRIDE_DIR}/limits.conf"

log() {
  echo "[catalyst-tune] $*"
}

warn() {
  echo "[catalyst-tune] WARNING: $*" >&2
}

err() {
  echo "[catalyst-tune] ERROR: $*" >&2
}

# ---------------------------------------------------------------------------
# 1. Sysctl tuning
# ---------------------------------------------------------------------------
log "Writing ${SYSCTL_CONF} ..."

cat > "${SYSCTL_CONF}" <<'EOF'
# File descriptors
fs.file-max = 2097152
fs.nr_open = 2097152

# Inotify
fs.inotify.max_user_instances = 8192
fs.inotify.max_user_watches = 524288

# Process/thread limits
kernel.threads-max = 4194304
kernel.pid_max = 4194304

# Memory maps (critical for JVM-based game servers)
vm.max_map_count = 2621440

# Network ports
net.ipv4.ip_local_port_range = 1024 65535

# Connection tracking (NAT)
net.netfilter.nf_conntrack_max = 2000000
net.netfilter.nf_conntrack_tcp_timeout_established = 86400
net.netfilter.nf_conntrack_udp_timeout = 60
net.netfilter.nf_conntrack_udp_timeout_stream = 120

# TCP performance
net.core.rmem_max = 134217728
net.core.wmem_max = 134217728
net.ipv4.tcp_rmem = 4096 87380 134217728
net.ipv4.tcp_wmem = 4096 65536 134217728
net.core.netdev_max_backlog = 50000
net.core.somaxconn = 65535
net.ipv4.tcp_max_syn_backlog = 65535
net.ipv4.tcp_congestion_control = bbr
net.ipv4.tcp_notsent_lowat = 16384

# Bridge / forwarding
net.bridge.bridge-nf-call-iptables = 1
net.ipv4.ip_forward = 1
net.ipv4.conf.all.forwarding = 1

# Virtual memory
# Dirty limits in absolute bytes: ratio-based limits scale with host RAM
# (40% of 128 GB = 51 GB of dirty pages before forced writeback) and turn
# world-save bursts into node-wide writeback storms that stall every
# server's fsyncs for seconds.
vm.dirty_background_bytes = 268435456
vm.dirty_bytes = 1073741824
vm.swappiness = 10
vm.vfs_cache_pressure = 50
EOF

# Netfilter conntrack and BBR keys only exist once their modules are loaded.
log "Loading required kernel modules ..."
if command -v modprobe >/dev/null 2>&1; then
  for mod in nf_conntrack br_netfilter tcp_bbr; do
    if ! modprobe "${mod}"; then
      warn "modprobe ${mod} failed — dependent sysctl keys may not be available on this kernel."
    fi
  done
else
  warn "modprobe not found; skipping module load (dependent keys may be unavailable)."
fi

log "Applying ${SYSCTL_CONF} ..."
sysctl_apply_failed=0
sysctl_output="$(mktemp)"
if sysctl --system >"${sysctl_output}" 2>&1; then
  log "sysctl --system applied successfully."
else
  warn "sysctl --system reported errors:"
  cat "${sysctl_output}" >&2
  if sysctl -p "${SYSCTL_CONF}" >"${sysctl_output}" 2>&1; then
    warn "Re-applied ${SYSCTL_CONF} successfully (other sysctl files had errors)."
  else
    cat "${sysctl_output}" >&2
    sysctl_apply_failed=1
  fi
fi
rm -f "${sysctl_output}"

# Verification: every key we requested must read back exactly as configured.
log "Verifying applied sysctl values ..."
unapplied=0
raw_line=""
while IFS= read -r raw_line || [[ -n "${raw_line}" ]]; do
  line="${raw_line%%#*}"
  [[ -z "${line//[[:space:]]/}" ]] && continue
  [[ "${line}" == *=* ]] || continue
  key="${line%%=*}"
  expected="${line#*=}"
  key="$(printf '%s' "${key}" | tr -d '[:space:]')"
  expected="$(printf '%s' "${expected}" | tr -s '[:space:]' ' ' | sed -e 's/^ //' -e 's/ $//')"
  actual="$(sysctl -n "${key}" 2>/dev/null || true)"
  actual="$(printf '%s' "${actual}" | tr -s '[:space:]' ' ' | sed -e 's/^ //' -e 's/ $//')"
  if [[ -z "${actual}" || "${actual}" != "${expected}" ]]; then
    err "${key}: expected '${expected}', got '${actual:-<unavailable>}'"
    unapplied=$((unapplied + 1))
  fi
done < "${SYSCTL_CONF}"
if [[ "${unapplied}" -gt 0 ]]; then
  err "${unapplied} sysctl key(s) were not applied; refusing to report success."
  exit 1
fi
if [[ "${sysctl_apply_failed}" -ne 0 ]]; then
  err "sysctl failed to apply ${SYSCTL_CONF}."
  exit 1
fi

# ---------------------------------------------------------------------------
# 2. Conntrack hashsize (must be >= max/8)
# ---------------------------------------------------------------------------
log "Setting conntrack hashsize ..."
HASHSIZE_PATH="/sys/module/nf_conntrack/parameters/hashsize"
if [[ -e "${HASHSIZE_PATH}" ]]; then
  if ! echo 524288 > "${HASHSIZE_PATH}"; then
    err "failed to write conntrack hashsize to ${HASHSIZE_PATH}"
    exit 1
  fi
  actual_hashsize="$(cat "${HASHSIZE_PATH}" 2>/dev/null || true)"
  if [[ "${actual_hashsize}" != "524288" ]]; then
    err "conntrack hashsize expected 524288, got '${actual_hashsize:-<unreadable>}'"
    exit 1
  fi
else
  warn "${HASHSIZE_PATH} not present; conntrack hashsize could not be verified."
fi

# Ensure module option persists across reboots
mkdir -p "$(dirname "${MODPROBE_CONNTRACK}")"
if ! grep -q "options nf_conntrack hashsize=524288" "${MODPROBE_CONNTRACK}" 2>/dev/null; then
  echo 'options nf_conntrack hashsize=524288' >> "${MODPROBE_CONNTRACK}"
fi

# ---------------------------------------------------------------------------
# 3. Loop devices
# ---------------------------------------------------------------------------
log "Configuring loop devices ..."
mkdir -p "$(dirname "${MODPROBE_LOOP}")"
if ! grep -q "options loop max_loop=512" "${MODPROBE_LOOP}" 2>/dev/null; then
  echo 'options loop max_loop=512' > "${MODPROBE_LOOP}"
fi

# Reload loop module only if safe (no active loop devices)
if command -v losetup &>/dev/null; then
  ACTIVE_LOOPS=$(losetup -a 2>/dev/null | wc -l || echo 0)
  if [[ "${ACTIVE_LOOPS}" -eq 0 ]]; then
    modprobe -r loop 2>/dev/null || true
    modprobe loop 2>/dev/null || true
  else
    log "Skipping loop module reload (active loop devices detected)."
  fi
else
  modprobe -r loop 2>/dev/null || true
  modprobe loop 2>/dev/null || true
fi

# ---------------------------------------------------------------------------
# 4. Systemd override for catalyst-agent.service
# ---------------------------------------------------------------------------
log "Creating systemd override ${SERVICE_OVERRIDE} ..."
mkdir -p "${SERVICE_OVERRIDE_DIR}"

cat > "${SERVICE_OVERRIDE}" <<'EOF'
[Service]
LimitNOFILE=1048576
LimitNOFILESoft=1048576
# Bounded: infinity lets a fork bomb wedge the node. Matches the agent unit.
TasksMax=8192
# Neutral service weights; do not boost housekeeping above sibling services.
# Game containers live in a separate hierarchy: this is not a resource cap.
CPUWeight=100
IOWeight=100
# Mirrors the hardening in deploy-agent.sh write_systemd_unit (documented there).
# @mount is required: mount(2)/umount2(2) are not in @system-service, and without
# it loop mounts via nsenter die with SIGSYS.
ProtectHome=true
RestrictNamespaces=mnt net uts ipc
SystemCallFilter=@system-service @mount
# RestrictSUIDSGID must stay disabled: enabling it makes systemd deny
# openat2(2) with ENOSYS, and Fedora 44's GNU tar needs openat2, so backup
# restores abort with "Function not implemented" (systemd/systemd#43314).
# The main unit sets this too; the drop-in repeats it so a stale drop-in from
# an earlier tuning run cannot re-enable it.
RestrictSUIDSGID=no
EOF

systemctl daemon-reload

if systemctl is-active --quiet catalyst-agent 2>/dev/null; then
  log "Restarting catalyst-agent.service ..."
  systemctl restart catalyst-agent || true
else
  log "catalyst-agent.service not active; override written but not restarted."
fi

log "Catalyst node tuning applied successfully."
