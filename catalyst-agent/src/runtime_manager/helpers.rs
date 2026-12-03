//! Low-level helper functions for containerd operations.

use super::*;
use std::collections::BTreeSet;

/// Detect the actual cgroup interface once, without creating a scratch cgroup.
/// ProtectControlGroups makes the agent's hierarchy read-only, and the v2 root
/// has no cpu.max.burst file even when its controller-enabled children do.
pub fn kernel_supports_cpu_burst() -> bool {
    static SUPPORTED: std::sync::LazyLock<bool> =
        std::sync::LazyLock::new(|| cpu_burst_supported_at(Path::new("/sys/fs/cgroup")));
    *SUPPORTED
}

fn cpu_burst_supported_at(root: &Path) -> bool {
    // A cgroup-namespaced agent may see its non-root group at the mount root.
    if root.join("cpu.max.burst").exists() {
        return true;
    }
    // On a host, inspect existing first-level groups (e.g. system.slice or
    // the configured container namespace). CPU limits already require the
    // controller; the presence of its burst file establishes kernel support.
    fs::read_dir(root).is_ok_and(|entries| {
        entries.flatten().any(|entry| {
            entry.file_type().is_ok_and(|kind| kind.is_dir())
                && entry.path().join("cpu.max.burst").exists()
        })
    })
}

pub fn format_bytes(bytes: u64) -> String {
    const KB: u64 = 1024;
    const MB: u64 = 1024 * KB;
    const GB: u64 = 1024 * MB;
    match bytes {
        0..=KB => format!("{}B", bytes),
        b @ 1..=MB => format!("{:.1}KB", b as f64 / KB as f64),
        b @ 1..=GB => format!("{:.1}MB", b as f64 / MB as f64),
        b => format!("{:.1}GB", b as f64 / GB as f64),
    }
}

pub async fn get_container_pids(cgroup_path: &str) -> Option<Vec<u32>> {
    let content = tokio::fs::read_to_string(format!("{}/cgroup.procs", cgroup_path))
        .await
        .ok()?;
    let pids: Vec<u32> = content
        .lines()
        .filter_map(|l| l.trim().parse().ok())
        .collect();
    if pids.is_empty() {
        None
    } else {
        Some(pids)
    }
}

pub async fn read_network_io(cgroup_path: &str) -> Option<(u64, u64, String)> {
    let pids = get_container_pids(cgroup_path).await?;
    // #444: `/proc/<pid>/net/dev` counts every interface the process can see.
    // A container on host networking sees the node's interfaces, so its
    // "own" counters are the node's — including traffic from other workloads.
    // Report nothing for such a container instead of attributing node traffic
    // to it; the node totals are reported separately by the health report.
    let scope = pid_netns_scope(pids[0]);
    if scope != NetNamespaceScope::Isolated {
        debug!(
            "Container pid {} has scope {:?}; node-wide counters are not attributed to this server",
            pids[0], scope
        );
        return None;
    }
    let content = tokio::fs::read_to_string(format!("/proc/{}/net/dev", pids[0]))
        .await
        .ok()?;
    let mut total_rx: u64 = 0;
    let mut total_tx: u64 = 0;
    for line in content.lines().skip(2) {
        let parts: Vec<&str> = line.split_whitespace().collect();
        if parts.len() >= 10 {
            if let Ok(rx) = parts[1].parse::<u64>() {
                total_rx += rx;
            }
            if let Ok(tx) = parts[9].parse::<u64>() {
                total_tx += tx;
            }
        }
    }
    Some((
        total_rx,
        total_tx,
        format!(
            "↓ {} / ↑ {}",
            format_bytes(total_rx),
            format_bytes(total_tx)
        ),
    ))
}

/// Which interface counters a process's network namespace exposes (#444).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NetNamespaceScope {
    /// The process has its own network namespace: its counters are its own.
    Isolated,
    /// The process shares the host's network namespace: the counters are
    /// node-wide and cannot be attributed to a single workload.
    Host,
    /// The namespace could not be determined.
    Unknown,
}

/// Compare one process's network namespace with the host's.
///
/// `process` is the `/proc/<pid>/ns/net` link target (`net:[4026532508]`);
/// `host_references` are the same link for the host (pid 1 and this agent).
/// Counters are attributable only when at least one host reference was
/// readable and none of them matches.
pub fn netns_scope(process: Option<&str>, host_references: &[Option<String>]) -> NetNamespaceScope {
    let Some(process) = process else {
        return NetNamespaceScope::Unknown;
    };
    let mut comparable = false;
    for reference in host_references.iter().flatten() {
        comparable = true;
        if reference == process {
            return NetNamespaceScope::Host;
        }
    }
    if comparable {
        NetNamespaceScope::Isolated
    } else {
        // Without a host reference there is nothing to compare against.
        NetNamespaceScope::Unknown
    }
}

fn read_netns_link(pid: u32) -> Option<String> {
    std::fs::read_link(format!("/proc/{}/ns/net", pid))
        .ok()
        .map(|target| target.to_string_lossy().to_string())
}

/// Network-namespace scope of `pid` relative to this node's host namespace.
///
/// pid 1 and the agent itself are used as host references: on a node the agent
/// runs in the host namespace, and inside a container runtime (LXC) pid 1 is
/// that runtime's init, which is still the "host" for the servers it runs.
pub fn pid_netns_scope(pid: u32) -> NetNamespaceScope {
    let host_references = [read_netns_link(1), read_netns_link(std::process::id())];
    netns_scope(read_netns_link(pid).as_deref(), &host_references)
}

pub async fn read_block_io(cgroup_path: &str) -> Option<(u64, u64, String)> {
    let content = tokio::fs::read_to_string(format!("{}/io.stat", cgroup_path))
        .await
        .ok()?;
    let mut read_bytes: u64 = 0;
    let mut write_bytes: u64 = 0;
    for line in content.lines() {
        // Sum every device: the old "8:" filter only matched SCSI/SATA
        // majors, so NVMe (259), device-mapper (253/254) and virtio hosts
        // reported 0 disk I/O forever.
        let parts: Vec<&str> = line.split_whitespace().collect();
        for part in &parts {
            if let Some(val) = part.strip_prefix("rbytes=") {
                read_bytes += val.parse::<u64>().unwrap_or(0);
            }
            if let Some(val) = part.strip_prefix("wbytes=") {
                write_bytes += val.parse::<u64>().unwrap_or(0);
            }
        }
    }
    Some((
        read_bytes,
        write_bytes,
        format!(
            "↓ {} / ↑ {}",
            format_bytes(read_bytes),
            format_bytes(write_bytes)
        ),
    ))
}

pub async fn rotate_logs(console_log_dir: &Path, container_id: &str) {
    let io_dir = console_log_dir.join(container_id);
    for log_name in &["stdout", "stderr"] {
        let log_path = io_dir.join(log_name);
        if let Ok(metadata) = tokio::fs::metadata(&log_path).await {
            if metadata.len() > MAX_LOG_SIZE {
                // The containerd shim holds this file open with O_APPEND for the
                // task's lifetime, so rename+create breaks the writer: the shim
                // keeps appending to the renamed inode and console output goes
                // dark. Copy-then-truncate keeps the inode (verified: the shim's
                // next write lands at offset 0 after truncate).
                let rotated = io_dir.join(format!("{}.1", log_name));
                let _ = tokio::fs::copy(&log_path, &rotated).await;
                let _ = tokio::fs::File::create(&log_path).await; // truncate in place
                info!(
                    "Rotated log for container {}: {} (was {} bytes)",
                    container_id,
                    log_name,
                    metadata.len()
                );
            }
        }
    }
}

/// Resolve a CNI plugin binary path under `bin_dir`, allowlisting the plugin
/// type to a strict basename (`^[A-Za-z0-9_-]+$`, max 64 chars). The `type`
/// field comes from panel-influenced CNI JSON, so `/`, `.`, and NUL are
/// rejected outright (no traversal, no hidden extensions) and the result is
/// verified to stay under the canonicalized `bin_dir`.
pub fn resolve_cni_plugin_path(
    bin_dir: &Path,
    plugin_type: &str,
) -> Result<PathBuf, crate::errors::AgentError> {
    use crate::errors::AgentError;
    if plugin_type.is_empty() || plugin_type.len() > 64 {
        return Err(AgentError::InvalidRequest(format!(
            "Invalid CNI plugin type '{}': must be 1-64 characters",
            plugin_type
        )));
    }
    if !plugin_type
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
    {
        return Err(AgentError::InvalidRequest(format!(
            "Invalid CNI plugin type '{}': allowed characters are A-Z, a-z, 0-9, '-', '_'",
            plugin_type
        )));
    }
    let candidate = bin_dir.join(plugin_type);
    // Belt-and-suspenders: separators are rejected above so the join is
    // lexical, but verify against the canonical base dir when it resolves.
    if let (Ok(canonical_base), Ok(canonical)) = (bin_dir.canonicalize(), candidate.canonicalize())
    {
        if canonical.parent() != Some(canonical_base.as_path()) {
            return Err(AgentError::InvalidRequest(format!(
                "CNI plugin '{}' escapes the plugin directory",
                plugin_type
            )));
        }
        return Ok(canonical);
    }
    Ok(candidate)
}

pub fn discover_cni_bin_dir(configured_dir: &Path) -> PathBuf {
    const REQUIRED_PLUGINS: &[&str] = &["bridge", "host-local", "macvlan"];

    // Check the configured directory first
    let has_all = REQUIRED_PLUGINS
        .iter()
        .all(|plugin| configured_dir.join(plugin).exists());
    if has_all {
        return configured_dir.to_path_buf();
    }

    // Fall back to standard locations
    for dir in CNI_FALLBACK_BIN_DIRS {
        let has_all = REQUIRED_PLUGINS
            .iter()
            .all(|plugin| Path::new(&format!("{}/{}", dir, plugin)).exists());
        if has_all {
            return PathBuf::from(dir);
        }
    }

    // Default to the configured dir (error will be raised later when plugin is not found)
    configured_dir.to_path_buf()
}

pub fn parse_ctr_event_line(line: &str) -> Option<CtrEvent> {
    // 7 space-delimited fields; the last one is the JSON payload.
    let mut parts = line.splitn(7, ' ');
    let _date = parts.next()?; // "2026-05-21"
    let _time = parts.next()?; // "20:34:35.416197115"
    let _off = parts.next()?; // "+0000"
    let _zone = parts.next()?; // "UTC"
    let _ns = parts.next()?; // "catalyst"
    let topic = parts.next()?.to_string();
    let json = parts.next()?;

    // Extract container ID from the JSON payload's "id" field.
    let container_id = json
        .find("\"id\":\"")
        .and_then(|start| {
            let after = &json[start + 6..]; // skip "id":"
            after.find('"').map(|end| after[..end].to_string())
        })
        .or_else(|| {
            // Fallback: "id":<value> (no quotes, unlikely)
            json.find("\"id\":").map(|start| {
                let after = &json[start + 5..];
                let end = after.find([',', '}']).unwrap_or(after.len());
                after[..end].trim_matches('"').to_string()
            })
        })?;

    Some(CtrEvent {
        topic,
        container_id,
    })
}

pub fn load_named_cni_plugin_config(cni_dir: &Path, network: &str) -> Option<serde_json::Value> {
    let candidates = [
        cni_dir.join(format!("{}.conflist", network)),
        cni_dir.join(format!("{}.conf", network)),
    ];

    for path in candidates {
        let raw = match fs::read_to_string(&path) {
            Ok(v) => v,
            Err(_) => continue,
        };
        let parsed = match serde_json::from_str::<serde_json::Value>(&raw) {
            Ok(v) => v,
            Err(e) => {
                warn!(
                    "Invalid CNI config JSON at {} for network {}: {}",
                    path.display(),
                    network,
                    e
                );
                continue;
            }
        };

        // Handle .conflist files by selecting the first plugin entry.
        if let Some(plugins) = parsed.get("plugins").and_then(|v| v.as_array()) {
            if let Some(first) = plugins.first() {
                let mut cfg = first.clone();
                if cfg.get("name").is_none() {
                    cfg["name"] = parsed
                        .get("name")
                        .cloned()
                        .unwrap_or_else(|| serde_json::json!(network));
                }
                if cfg.get("cniVersion").is_none() {
                    cfg["cniVersion"] = parsed
                        .get("cniVersion")
                        .cloned()
                        .unwrap_or_else(|| serde_json::json!("0.4.0"));
                }
                info!("Loaded CNI network '{}' from {}", network, path.display());
                return Some(cfg);
            }
        }

        // Handle single-plugin .conf files.
        if parsed.get("type").is_some() {
            let mut cfg = parsed;
            if cfg.get("name").is_none() {
                cfg["name"] = serde_json::json!(network);
            }
            if cfg.get("cniVersion").is_none() {
                cfg["cniVersion"] = serde_json::json!("0.4.0");
            }
            info!("Loaded CNI network '{}' from {}", network, path.display());
            return Some(cfg);
        }
    }

    None
}

pub async fn detect_default_route_interface() -> Option<String> {
    let output = tokio::process::Command::new("ip")
        .args(["-4", "route", "show", "default"])
        .output()
        .await
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let route = String::from_utf8_lossy(&output.stdout);
    let parts: Vec<&str> = route.split_whitespace().collect();
    let idx = parts.iter().position(|&p| p == "dev")?;
    let iface = parts.get(idx + 1)?.to_string();
    if iface.is_empty() || iface == "lo" {
        return None;
    }
    Some(iface)
}

pub async fn detect_host_network() -> Option<(String, String, String)> {
    // Try IPv4 default route first, then IPv6
    let (output, is_v6) = if let Ok(output) = tokio::process::Command::new("ip")
        .args(["-4", "route", "show", "default"])
        .output()
        .await
    {
        (output, false)
    } else if let Ok(output) = tokio::process::Command::new("ip")
        .args(["-6", "route", "show", "default"])
        .output()
        .await
    {
        (output, true)
    } else {
        return None;
    };

    let route = String::from_utf8_lossy(&output.stdout);
    let mut parts = route.split_whitespace();
    let mut gateway = None;
    let mut iface = None;
    while let Some(part) = parts.next() {
        if part == "via" {
            gateway = parts.next().map(|s| s.to_string());
        } else if part == "dev" {
            iface = parts.next().map(|s| s.to_string());
        }
    }
    let gateway = gateway?;
    let iface = iface?;

    // Parse interface address for the matching family
    let family_arg = if is_v6 { "-6" } else { "-4" };
    let output = tokio::process::Command::new("ip")
        .args([family_arg, "-o", "addr", "show", &iface])
        .output()
        .await
        .ok()?;
    let addr_line = String::from_utf8_lossy(&output.stdout);
    let cidr = addr_line.lines().find_map(|line| {
        let mut parts = line.split_whitespace();
        while let Some(part) = parts.next() {
            if (part == "inet" && !is_v6) || (part == "inet6" && is_v6) {
                return parts.next().map(|s| s.to_string());
            }
        }
        None
    })?;
    let (ip_str, prefix_str) = cidr.split_once('/')?;
    let prefix: u32 = prefix_str.parse().ok()?;

    if is_v6 {
        let ip: std::net::Ipv6Addr = ip_str.parse().ok()?;
        let addr_u128 = u128::from(ip);
        let mask = if prefix == 0 {
            0u128
        } else {
            u128::MAX << (128 - prefix)
        };
        let net_addr = std::net::Ipv6Addr::from(addr_u128 & mask);
        let subnet = format!("{}/{}", net_addr, prefix);
        Some((iface, subnet, gateway))
    } else {
        let ip: Ipv4Addr = ip_str.parse().ok()?;
        let mask = if prefix == 0 {
            0u32
        } else {
            !0u32 << (32 - prefix)
        };
        let net_addr = Ipv4Addr::from(u32::from(ip) & mask);
        let subnet = format!("{}/{}", net_addr, prefix);
        Some((iface, subnet, gateway))
    }
}

pub fn calculate_ip_range_from_subnet(cidr: &str) -> (String, String) {
    if cidr.contains(':') {
        // IPv6
        let parts: Vec<&str> = cidr.split('/').collect();
        if parts.len() != 2 {
            warn!("Invalid IPv6 CIDR format '{}', using default range", cidr);
            return ("fd00::10".to_string(), "fd00::fff0".to_string());
        }

        let addr_str = parts[0];
        let prefix_str = parts[1];
        let prefix: u32 = match prefix_str.parse() {
            Ok(p) if p <= 128 => p,
            _ => {
                warn!(
                    "Invalid IPv6 CIDR prefix '{}', using default range",
                    prefix_str
                );
                return ("fd00::10".to_string(), "fd00::fff0".to_string());
            }
        };

        let addr: std::net::Ipv6Addr = match addr_str.parse() {
            Ok(a) => a,
            Err(_) => {
                warn!("Invalid IPv6 address '{}', using default range", addr_str);
                return ("fd00::10".to_string(), "fd00::fff0".to_string());
            }
        };

        let addr_u128 = u128::from(addr);
        let mask = if prefix == 0 {
            0u128
        } else {
            u128::MAX << (128 - prefix)
        };
        let network = addr_u128 & mask;
        let broadcast = network | (!mask);

        if broadcast <= network + 1 {
            warn!(
                "CIDR '{}' has no usable addresses, using default range",
                cidr
            );
            return ("fd00::10".to_string(), "fd00::fff0".to_string());
        }

        let (start, end) = if prefix < 64 {
            let default_start = network + 10;
            let default_end = broadcast - 5;
            (
                default_start.max(network + 1),
                default_end.min(broadcast - 1),
            )
        } else {
            (network + 1, broadcast - 1)
        };

        (
            std::net::Ipv6Addr::from(start).to_string(),
            std::net::Ipv6Addr::from(end).to_string(),
        )
    } else {
        // IPv4
        let parts: Vec<&str> = cidr.split('/').collect();
        if parts.len() != 2 {
            warn!("Invalid CIDR format '{}', using default range", cidr);
            return ("10.0.0.10".to_string(), "10.0.0.250".to_string());
        }

        let addr_str = parts[0];
        let prefix_str = parts[1];
        let prefix: u32 = match prefix_str.parse() {
            Ok(p) if p <= 32 => p,
            _ => {
                warn!("Invalid CIDR prefix '{}', using default range", prefix_str);
                return ("10.0.0.10".to_string(), "10.0.0.250".to_string());
            }
        };

        let addr: std::net::Ipv4Addr = match addr_str.parse() {
            Ok(a) => a,
            Err(_) => {
                warn!("Invalid IP address '{}', using default range", addr_str);
                return ("10.0.0.10".to_string(), "10.0.0.250".to_string());
            }
        };

        let addr_u32 = u32::from(addr);
        let mask = if prefix == 0 {
            0u32
        } else {
            !0u32 << (32 - prefix)
        };
        let network = addr_u32 & mask;
        let broadcast = network | (!mask);

        if broadcast <= network + 1 {
            warn!(
                "CIDR '{}' has no usable addresses, using default range",
                cidr
            );
            return ("10.0.0.10".to_string(), "10.0.0.250".to_string());
        }

        // Usable range is network+1 to broadcast-1.
        // For larger subnets (/8, /16) provide a reasonable sub-range.
        let (start, end) = if prefix < 24 {
            let default_start = network + 10;
            let default_end = broadcast - 5;
            (
                default_start.max(network + 1),
                default_end.min(broadcast - 1),
            )
        } else {
            (network + 1, broadcast - 1)
        };

        (
            std::net::Ipv4Addr::from(start).to_string(),
            std::net::Ipv4Addr::from(end).to_string(),
        )
    }
}

pub fn create_fifo(path: &Path) -> std::io::Result<()> {
    match mkfifo(path, Mode::from_bits_truncate(0o600)) {
        Ok(()) => Ok(()),
        Err(Errno::EEXIST) => Ok(()),
        Err(err) => Err(std::io::Error::other(err)),
    }
}

pub fn open_fifo_rdwr(path: &Path) -> AgentResult<File> {
    let file = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .custom_flags(libc::O_NONBLOCK | libc::O_CLOEXEC)
        .open(path)
        .map_err(|e| AgentError::ContainerError(format!("open FIFO: {}", e)))?;
    if let Ok(flags) = fcntl(&file, FcntlArg::F_GETFL) {
        let mut of = OFlag::from_bits_truncate(flags);
        of.remove(OFlag::O_NONBLOCK);
        let _ = fcntl(&file, FcntlArg::F_SETFL(of));
    }
    Ok(file)
}

/// Bound work inside the blocking closure: dropping a spawn_blocking join
/// handle does not cancel a FIFO open or write already running on its worker.
pub(super) fn write_fifo_until(
    file: &File,
    mut bytes: &[u8],
    deadline: Instant,
) -> std::io::Result<()> {
    use std::os::unix::io::AsRawFd;
    let flags = fcntl(file, FcntlArg::F_GETFL)?;
    fcntl(
        file,
        FcntlArg::F_SETFL(OFlag::from_bits_truncate(flags) | OFlag::O_NONBLOCK),
    )?;
    while !bytes.is_empty() {
        if Instant::now() >= deadline {
            return Err(std::io::Error::new(
                std::io::ErrorKind::TimedOut,
                "stdin write timed out",
            ));
        }
        // SAFETY: the borrowed file owns a valid descriptor; bytes stays live
        // and readable for the entire write call.
        let n = unsafe { libc::write(file.as_raw_fd(), bytes.as_ptr().cast(), bytes.len()) };
        if n > 0 {
            bytes = &bytes[n as usize..];
        } else if n == 0 {
            return Err(std::io::Error::new(
                std::io::ErrorKind::WriteZero,
                "stdin FIFO wrote zero bytes",
            ));
        } else {
            let error = std::io::Error::last_os_error();
            match error.kind() {
                std::io::ErrorKind::Interrupted => continue,
                std::io::ErrorKind::WouldBlock => std::thread::sleep(Duration::from_millis(10)),
                _ => return Err(error),
            }
        }
    }
    Ok(())
}

pub(super) fn write_fifo_path_until(
    path: &Path,
    bytes: &[u8],
    deadline: Instant,
) -> std::io::Result<()> {
    loop {
        if Instant::now() >= deadline {
            return Err(std::io::Error::new(
                std::io::ErrorKind::TimedOut,
                "stdin FIFO reader did not open",
            ));
        }
        match fs::OpenOptions::new()
            .write(true)
            .custom_flags(libc::O_NONBLOCK | libc::O_CLOEXEC)
            .open(path)
        {
            Ok(file) => return write_fifo_until(&file, bytes, deadline),
            Err(error) if error.raw_os_error() == Some(libc::ENXIO) => {
                std::thread::sleep(Duration::from_millis(10));
            }
            Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(error) => return Err(error),
        }
    }
}

pub fn set_dir_perms(path: &Path, mode: u32) {
    if let Ok(md) = fs::metadata(path) {
        let mut p = md.permissions();
        p.set_mode(mode);
        fs::set_permissions(path, p).ok();
    }
}

/// Write a file bind-mounted into containers (resolv.conf/hosts/machine-id)
/// world-readable. The parent io_dir is 0700 root-only, so the file mode is
/// the only thing letting uid 1000 read it; a restrictive umask (027/077)
/// otherwise leaves DNS broken inside the container.
pub fn write_container_bind_file(path: &Path, content: &str) {
    if fs::write(path, content).is_ok() {
        set_dir_perms(path, 0o644);
    } else if let Ok(md) = fs::metadata(path) {
        // Write failed partway (or file predates us with tight perms):
        // still ensure a stale unreadable file cannot break DNS.
        let mut p = md.permissions();
        p.set_mode(0o644);
        fs::set_permissions(path, p).ok();
    }
}

pub fn parse_signal(signal: &str) -> u32 {
    match signal.to_ascii_uppercase().as_str() {
        "SIGTERM" | "15" => 15,
        "SIGINT" | "2" => 2,
        "SIGKILL" | "9" => 9,
        _ => 9,
    }
}

pub fn grpc_err(e: tonic::Status) -> AgentError {
    AgentError::ContainerError(format!(
        "containerd gRPC error ({}): {}",
        e.code(),
        e.message()
    ))
}

pub fn is_not_found(e: &tonic::Status) -> bool {
    e.message().contains("not found")
        || e.message().contains("process already finished")
        || e.code() == tonic::Code::NotFound
}

/// Bounds for a CPU mask, shared by the parser and the formatter.
///
/// These are independent of `MAX_CPU_CORES` (128): that one bounds the quota
/// math, this one bounds topology, and a 256-thread node legitimately has CPU
/// ids above 128.
const MAX_CPU_INDEX: u16 = 4095;
const MAX_CPU_ENTRIES: usize = 4096;
const MAX_CPU_LIST_LEN: usize = 512;

/// Parse a Linux cpuset list (`"0-3,6,8-11"`) into the CPU ids it names.
///
/// Strict on purpose: only the spelling `format_cpu_list` emits is accepted, so
/// a stored mask round-trips byte-for-byte and a typo (`"0-"`, `"3-1"`, `"01"`)
/// fails here instead of reaching a cgroup write. Surrounding and interior
/// spaces are tolerated because forms and hand-edited values carry them.
pub fn parse_cpu_list(mask: &str) -> Option<BTreeSet<u16>> {
    if mask.len() > MAX_CPU_LIST_LEN {
        return None;
    }
    let mut cpus = BTreeSet::new();
    let mut entries = 0usize;
    for item in mask.split(',') {
        let item = item.trim();
        if item.is_empty() {
            return None;
        }
        let (low, high) = match item.split_once('-') {
            Some((low, high)) => (low, high),
            None => (item, item),
        };
        let low = parse_cpu_index(low)?;
        let high = parse_cpu_index(high)?;
        if high < low {
            return None;
        }
        for cpu in low..=high {
            cpus.insert(cpu);
            entries += 1;
            if entries > MAX_CPU_ENTRIES {
                return None;
            }
        }
    }
    Some(cpus)
}

/// One decimal CPU id from a cpuset item: digits only, no sign, no leading
/// zero (so `"01"` and `"007"` are rejected), within the topology bound.
fn parse_cpu_index(value: &str) -> Option<u16> {
    if value.is_empty() || !value.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    if value.len() > 1 && value.starts_with('0') {
        return None;
    }
    let index: u32 = value.parse().ok()?;
    u16::try_from(index).ok().filter(|i| *i <= MAX_CPU_INDEX)
}

/// Render a CPU set in canonical cpuset form: ascending, contiguous runs
/// merged, no whitespace, a one-element run emitted as a bare id
/// (`{0,1,2,3,6}` -> `"0-3,6"`).
pub fn format_cpu_list(cpus: &BTreeSet<u16>) -> String {
    let mut out = String::new();
    let mut iter = cpus.iter().copied();
    let Some(mut start) = iter.next() else {
        return out;
    };
    let mut end = start;
    for cpu in iter {
        if cpu == end.saturating_add(1) {
            end = cpu;
            continue;
        }
        push_cpu_run(&mut out, start, end);
        start = cpu;
        end = cpu;
    }
    push_cpu_run(&mut out, start, end);
    out
}

fn push_cpu_run(out: &mut String, start: u16, end: u16) {
    if !out.is_empty() {
        out.push(',');
    }
    if start == end {
        out.push_str(&start.to_string());
    } else {
        out.push_str(&format!("{}-{}", start, end));
    }
}

/// The CPU set game containers may use on this node, in canonical form.
///
/// Containers are created with an absolute `linux.cgroupsPath`
/// (`"/catalyst/<id>"`, container_ops.rs:2500, image_and_spec.rs:1377), i.e. a
/// direct child of the cgroup mount root — so the root's effective CPU set is
/// exactly the set containers may use. On a nested LXC or a host with
/// `AllowedCPUs` that root is narrower than the machine, and this read reports
/// the narrowing rather than the CPU count.
///
/// Sources in order: cgroup v2, cgroup v1, the raw online mask (last resort on
/// a host exposing neither cpuset file). None when nothing is readable or the
/// content is empty/invalid — the caller then cannot verify a pin.
pub fn effective_cpu_set() -> Option<String> {
    const SOURCES: &[&str] = &[
        "/sys/fs/cgroup/cpuset.cpus.effective",
        "/sys/fs/cgroup/cpuset/cpuset.effective_cpus",
        "/sys/devices/system/cpu/online",
    ];
    SOURCES.iter().find_map(|path| {
        let raw = fs::read_to_string(path).ok()?;
        parse_cpu_list(raw.trim()).map(|cpus| format_cpu_list(&cpus))
    })
}

/// Reject a pin this node cannot honour: the mask must be a subset of the
/// effective CPU set. `None` for the available set means "cannot verify" (old
/// kernel, unreadable sysfs), not "invalid", so the start proceeds and runc's
/// own cgroup write is the final word.
///
/// A mask is never dropped or widened (plan R4): an impossible pin fails the
/// start loudly. The `cpu_affinity_unavailable:` prefix is matched by the panel
/// (`/cpu_affinity_unavailable:/i`) to answer with its coded error, so it is
/// part of the wire contract.
pub fn cpu_mask_is_available(mask: &str, available: Option<&str>) -> Result<(), String> {
    let Some(available) = available else {
        return Ok(());
    };
    // An unparseable available set gives us nothing to check against: treat it
    // like an unknown set rather than failing every start on that node.
    let Some(available_cpus) = parse_cpu_list(available) else {
        return Ok(());
    };
    let Some(mask_cpus) = parse_cpu_list(mask) else {
        return Err(format!(
            "invalid_cpu_affinity: '{}' is not a valid CPU list",
            mask
        ));
    };
    if mask_cpus.is_subset(&available_cpus) {
        return Ok(());
    }
    Err(format!(
        "cpu_affinity_unavailable: CPUs {} are not available on this node (available: {})",
        format_cpu_list(&mask_cpus),
        format_cpu_list(&available_cpus)
    ))
}

pub async fn find_container_cgroup(container_id: &str) -> Option<String> {
    find_cgroup_recursive("/sys/fs/cgroup", container_id).await
}

pub async fn find_cgroup_recursive(dir: &str, cid: &str) -> Option<String> {
    let mut entries = tokio::fs::read_dir(dir).await.ok()?;
    while let Ok(Some(entry)) = entries.next_entry().await {
        let p = entry.path();
        let n = entry.file_name().to_string_lossy().to_string();
        if n.contains(cid) {
            if let Ok(md) = tokio::fs::metadata(&p).await {
                if md.is_dir() {
                    return Some(p.to_string_lossy().to_string());
                }
            }
        }
        if !n.starts_with('.') {
            if let Ok(md) = tokio::fs::metadata(&p).await {
                if md.is_dir() {
                    if let Some(f) =
                        Box::pin(find_cgroup_recursive(&p.to_string_lossy(), cid)).await
                    {
                        return Some(f);
                    }
                }
            }
        }
    }
    None
}

pub async fn read_cgroup_cpu_usage(path: &str) -> Option<u64> {
    let content = tokio::fs::read_to_string(format!("{}/cpu.stat", path))
        .await
        .ok()?;
    for line in content.lines() {
        if line.starts_with("usage_usec") {
            return line.split_whitespace().nth(1)?.parse::<u64>().ok();
        }
    }
    Some(0)
}

/// CFS throttling counters from cgroup v2 `cpu.stat`. Returns
/// `(nr_periods, nr_throttled, throttled_usec)`; None when the file or
/// fields are absent (cgroup v1's cpu.stat has no throttled_usec layout
/// readable this way). Without these counters a throttled server is
/// indistinguishable from a busy one on CPU% graphs: usage_usec keeps
/// accruing at quota rate while the whole cgroup freezes each period.
pub async fn read_cgroup_cpu_throttling(path: &str) -> Option<(u64, u64, u64)> {
    let content = tokio::fs::read_to_string(format!("{}/cpu.stat", path))
        .await
        .ok()?;
    let (mut periods, mut throttled, mut throttled_usec) = (None, None, None);
    for line in content.lines() {
        let mut parts = line.split_whitespace();
        match parts.next() {
            Some("nr_periods") => periods = parts.next().and_then(|s| s.parse().ok()),
            Some("nr_throttled") => throttled = parts.next().and_then(|s| s.parse().ok()),
            Some("throttled_usec") => throttled_usec = parts.next().and_then(|s| s.parse().ok()),
            _ => {}
        }
    }
    Some((periods?, throttled?, throttled_usec?))
}

pub async fn read_cgroup_memory(path: &str) -> Option<u64> {
    let current_str = tokio::fs::read_to_string(format!("{}/memory.current", path))
        .await
        .ok()?;
    let current: u64 = current_str.trim().parse().ok()?;
    // cgroup v2 `memory.current` includes reclaimable page cache. Reporting
    // it directly inflates the bar (e.g. 1019 MiB vs 264 MiB working set).
    // Derive working set = current - inactive_file (v1: total_inactive_file),
    // matching `docker stats` / cAdvisor / Kubernetes `workingSetBytes`.
    if let Ok(stat) = tokio::fs::read_to_string(format!("{}/memory.stat", path)).await {
        for line in stat.lines() {
            let mut parts = line.split_whitespace();
            match parts.next() {
                Some("inactive_file") | Some("total_inactive_file") => {
                    if let Some(v) = parts.next().and_then(|s| s.parse::<u64>().ok()) {
                        return Some(current.saturating_sub(v));
                    }
                }
                _ => {}
            }
        }
    }
    Some(current)
}

pub async fn read_cgroup_memory_limit(path: &str) -> Option<u64> {
    let content = tokio::fs::read_to_string(format!("{}/memory.max", path))
        .await
        .ok()?;
    let trimmed = content.trim();
    if trimmed == "max" || trimmed.is_empty() {
        return Some(0);
    }
    trimmed.parse().ok()
}

/// Number of processes the kernel OOM killer has killed in this cgroup, from
/// cgroup v2 `memory.events` (v1: `memory.oom_control`). This counter — not
/// exit code 137 — is what distinguishes an OOM kill from a manual SIGKILL
/// (#439). `None` when neither file is readable.
pub async fn read_cgroup_oom_kills(path: &str) -> Option<u64> {
    for file in ["memory.events", "memory.oom_control"] {
        if let Ok(content) = tokio::fs::read_to_string(format!("{}/{}", path, file)).await {
            if let Some(count) = parse_oom_kill_count(&content) {
                return Some(count);
            }
        }
    }
    None
}

/// `oom_kill <n>` line of a cgroup memory control file. Exact key match:
/// v2 `memory.events` also carries `oom_group_kill`, which counts a
/// different event.
pub fn parse_oom_kill_count(content: &str) -> Option<u64> {
    content.lines().find_map(|line| {
        let mut parts = line.split_whitespace();
        if parts.next()? != "oom_kill" {
            return None;
        }
        parts.next()?.parse().ok()
    })
}

#[cfg(test)]
mod cni_plugin_path_tests {
    use super::*;

    #[test]
    fn cni_plugin_type_allowlist() {
        let dir = tempfile::tempdir().unwrap();
        // Valid plugin names resolve under the bin dir.
        for name in [
            "bridge",
            "host-local",
            "macvlan",
            "portmap",
            "firewall",
            "tuning",
        ] {
            let p = resolve_cni_plugin_path(dir.path(), name).unwrap();
            assert_eq!(p, dir.path().join(name));
        }
        // Traversal, separators, dots, NUL, empty, and overlong are rejected.
        for bad in [
            "../evil",
            "../../bin/sh",
            "a/b",
            "a\\b",
            ".",
            "..",
            "bridge.so",
            "evil government",
            "semi;colon",
            "dol$ar",
            "",
            "a\0b",
        ] {
            assert!(
                resolve_cni_plugin_path(dir.path(), bad).is_err(),
                "type '{}' must be rejected",
                bad
            );
        }
        assert!(resolve_cni_plugin_path(dir.path(), &"a".repeat(65)).is_err());
    }

    #[test]
    fn cni_plugin_path_canonicalizes_under_bin_dir() {
        // Real plugin file: canonicalized path stays under the bin dir.
        let dir = tempfile::tempdir().unwrap();
        fs::write(dir.path().join("bridge"), "#!/bin/sh").unwrap();
        let p = resolve_cni_plugin_path(dir.path(), "bridge").unwrap();
        assert!(p.starts_with(dir.path()));
        assert_eq!(p.file_name().unwrap(), "bridge");
    }

    #[test]
    fn container_bind_file_is_world_readable() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("resolv.conf");
        // Simulate a stale restrictive file from a hardened umask run.
        fs::write(&path, "stale").unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o600)).unwrap();
        write_container_bind_file(&path, "nameserver 1.1.1.1\n");
        assert_eq!(fs::read_to_string(&path).unwrap(), "nameserver 1.1.1.1\n");
        let mode = fs::metadata(&path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o644, "uid 1000 must be able to read resolv.conf");
    }

    #[test]
    fn fifo_without_reader_returns_timeout_instead_of_parking_worker() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("stdin");
        create_fifo(&path).unwrap();
        let error = write_fifo_path_until(
            &path,
            b"command\n",
            Instant::now() + Duration::from_millis(50),
        )
        .unwrap_err();
        assert_eq!(error.kind(), std::io::ErrorKind::TimedOut);
    }

    #[test]
    fn full_fifo_returns_timeout_when_game_stops_reading() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("stdin");
        create_fifo(&path).unwrap();
        let file = open_fifo_rdwr(&path).unwrap();
        let payload = vec![b'x'; 2 * 1024 * 1024];
        let error = write_fifo_until(&file, &payload, Instant::now() + Duration::from_millis(50))
            .unwrap_err();
        assert_eq!(error.kind(), std::io::ErrorKind::TimedOut);
    }

    #[test]
    fn fifo_delivers_input_byte_exactly() {
        use std::io::Read;
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("stdin");
        create_fifo(&path).unwrap();
        let mut reader = open_fifo_rdwr(&path).unwrap();
        write_fifo_path_until(
            &path,
            b"say hello\n",
            Instant::now() + Duration::from_secs(1),
        )
        .unwrap();
        let mut received = [0; 10];
        reader.read_exact(&mut received).unwrap();
        assert_eq!(&received, b"say hello\n");
    }

    #[test]
    fn detects_cpu_burst_on_children_when_host_root_has_no_interface() {
        let dir = tempfile::tempdir().unwrap();
        let slice = dir.path().join("system.slice");
        fs::create_dir(&slice).unwrap();
        fs::write(slice.join("cpu.max.burst"), "0\n").unwrap();
        assert!(!dir.path().join("cpu.max.burst").exists());
        assert!(cpu_burst_supported_at(dir.path()));
        assert!(!dir.path().join("catalyst").exists());
    }

    #[test]
    fn detects_cpu_burst_at_namespaced_root_and_omits_unsupported_interface() {
        let dir = tempfile::tempdir().unwrap();
        assert!(!cpu_burst_supported_at(dir.path()));
        fs::write(dir.path().join("cpu.max.burst"), "0\n").unwrap();
        assert!(cpu_burst_supported_at(dir.path()));
    }

    #[test]
    fn expired_fifo_work_does_not_deliver_stale_input() {
        use std::io::Read;
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("stdin");
        create_fifo(&path).unwrap();
        let mut reader = open_fifo_rdwr(&path).unwrap();
        let error = write_fifo_until(
            &reader,
            b"stale\n",
            Instant::now() - Duration::from_millis(1),
        )
        .unwrap_err();
        assert_eq!(error.kind(), std::io::ErrorKind::TimedOut);
        let mut byte = [0];
        assert_eq!(
            reader.read(&mut byte).unwrap_err().kind(),
            std::io::ErrorKind::WouldBlock
        );
    }
}

#[cfg(test)]
mod cpu_affinity_tests {
    use super::*;

    fn set(ids: &[u16]) -> BTreeSet<u16> {
        ids.iter().copied().collect()
    }

    #[test]
    fn parses_cpuset_lists() {
        let cases: &[(&str, &[u16])] = &[
            ("0", &[0]),
            ("0-3", &[0, 1, 2, 3]),
            ("0-3,6", &[0, 1, 2, 3, 6]),
            // Spaces around items are tolerated (forms, hand-edited values).
            ("0-3, 6", &[0, 1, 2, 3, 6]),
            (" 2,0-1 ", &[0, 1, 2]),
            (
                "0-15,32-47",
                &[
                    0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 32, 33, 34, 35, 36, 37,
                    38, 39, 40, 41, 42, 43, 44, 45, 46, 47,
                ],
            ),
            ("4095", &[4095]),
        ];
        for (mask, expected) in cases {
            assert_eq!(
                parse_cpu_list(mask).as_ref(),
                Some(&set(expected)),
                "mask {:?}",
                mask
            );
        }
    }

    #[test]
    fn rejects_malformed_cpuset_lists() {
        for mask in [
            "", " ", "0-", "-0", "3-1", "01", "0,,1", "0-1,", ",0", "a", "0-a", "0 - 1", "0-4096",
            "99999", "+1", "--1", "0-1-2", "1e3",
        ] {
            assert!(
                parse_cpu_list(mask).is_none(),
                "mask {:?} must be rejected",
                mask
            );
        }
        // Length and entry bounds (a sub-512-byte mask is accepted, an
        // over-512-byte one is not).
        assert!(parse_cpu_list(&vec!["1"; 100].join(",")).is_some());
        assert!(parse_cpu_list(&vec!["1"; 300].join(",")).is_none());
        // 4096 ids is the cap; one more entry (a duplicate id) is not.
        assert!(parse_cpu_list("0-4095").is_some());
        assert!(parse_cpu_list("0-4095,0").is_none());
    }

    #[test]
    fn formats_canonical_cpuset_lists() {
        let cases: &[(&[u16], &str)] = &[
            (&[0, 1, 2, 3, 6], "0-3,6"),
            (&[0, 1, 2], "0-2"),
            (&[5], "5"),
            (&[0, 2, 4], "0,2,4"),
            (&[0, 1, 2, 3], "0-3"),
            (&[0, 15, 16, 47], "0,15-16,47"),
            (&[], ""),
        ];
        for (cpus, expected) in cases {
            assert_eq!(&format_cpu_list(&set(cpus)), expected, "cpus {:?}", cpus);
        }
    }

    #[test]
    fn normalisation_is_idempotent() {
        for mask in ["2,0-1", "0-3, 6", "0-15,32-47", "3,1,2"] {
            let canonical = format_cpu_list(&parse_cpu_list(mask).expect(mask));
            assert_eq!(
                format_cpu_list(&parse_cpu_list(&canonical).unwrap()),
                canonical
            );
        }
        assert_eq!(format_cpu_list(&parse_cpu_list("2,0-1").unwrap()), "0-2");
        assert_eq!(format_cpu_list(&parse_cpu_list("0-3, 6").unwrap()), "0-3,6");
    }

    #[test]
    fn effective_cpu_set_is_canonical_when_present() {
        // Host-dependent by nature: when a source is readable the value must be
        // canonical, and re-parsing it must yield the same string.
        if let Some(available) = effective_cpu_set() {
            assert!(!available.is_empty());
            let parsed = parse_cpu_list(&available).expect("effective set must parse");
            assert_eq!(format_cpu_list(&parsed), available);
        }
    }

    #[test]
    fn mask_availability_tables() {
        // Unknown node set: cannot verify, so the pin is accepted.
        assert_eq!(cpu_mask_is_available("0-3", None), Ok(()));
        // Subset, exact match, and the sparse-set case.
        assert_eq!(cpu_mask_is_available("0-3", Some("0-15")), Ok(()));
        assert_eq!(cpu_mask_is_available("0-15", Some("0-15")), Ok(()));
        assert_eq!(cpu_mask_is_available("32-33", Some("0-15,32-47")), Ok(()));
        // Not a subset: loud failure naming both sets.
        assert_eq!(
            cpu_mask_is_available("16", Some("0-15,32-47")),
            Err(
                "cpu_affinity_unavailable: CPUs 16 are not available on this node (available: 0-15,32-47)"
                    .to_string()
            )
        );
        assert_eq!(
            cpu_mask_is_available("0-16", Some("0-15")),
            Err(
                "cpu_affinity_unavailable: CPUs 0-16 are not available on this node (available: 0-15)"
                    .to_string()
            )
        );
        // An unreadable available set degrades to "unknown", never to a failure.
        assert_eq!(cpu_mask_is_available("0-3", Some("nonsense")), Ok(()));
        // A malformed mask is still an error, with the invalid-request prefix.
        let err = cpu_mask_is_available("3-1", Some("0-15")).unwrap_err();
        assert!(err.starts_with("invalid_cpu_affinity: "), "{}", err);
    }
}

#[cfg(test)]
mod oom_kill_count_tests {
    use super::*;

    #[test]
    fn parses_v2_memory_events() {
        let events = "low 0\nhigh 0\nmax 0\noom 1\noom_kill 1\noom_group_kill 0\n";
        assert_eq!(parse_oom_kill_count(events), Some(1));
    }

    #[test]
    fn parses_v1_oom_control() {
        let control = "oom_kill_disable 0\nunder_oom 0\noom_kill 3\n";
        assert_eq!(parse_oom_kill_count(control), Some(3));
    }

    #[test]
    fn oom_group_kill_is_a_different_counter() {
        // A group kill line alone must not be mistaken for oom_kill.
        assert_eq!(parse_oom_kill_count("oom 1\noom_group_kill 2\n"), None);
    }

    #[tokio::test]
    async fn unreadable_cgroup_reports_no_evidence() {
        let dir = tempfile::tempdir().unwrap();
        assert_eq!(
            read_cgroup_oom_kills(dir.path().to_str().unwrap()).await,
            None
        );
        tokio::fs::write(dir.path().join("memory.events"), "oom_kill 7\n")
            .await
            .unwrap();
        assert_eq!(
            read_cgroup_oom_kills(dir.path().to_str().unwrap()).await,
            Some(7)
        );
    }
}

#[cfg(test)]
mod netns_scope_tests {
    use super::*;

    #[test]
    fn a_process_in_the_host_namespace_has_no_attributable_counters() {
        // #444: same namespace as the host → node-wide counters.
        assert_eq!(
            netns_scope(Some("net:[4026531840]"), &[Some("net:[4026531840]".into())]),
            NetNamespaceScope::Host
        );
        // Matching either host reference is enough (pid 1 or the agent).
        assert_eq!(
            netns_scope(
                Some("net:[4026531840]"),
                &[None, Some("net:[4026531840]".into())]
            ),
            NetNamespaceScope::Host
        );
    }

    #[test]
    fn a_private_namespace_is_attributable() {
        assert_eq!(
            netns_scope(
                Some("net:[4026532508]"),
                &[
                    Some("net:[4026531840]".into()),
                    Some("net:[4026531840]".into())
                ]
            ),
            NetNamespaceScope::Isolated
        );
    }

    #[test]
    fn an_unknown_namespace_is_never_attributed() {
        // No link for the process at all.
        assert_eq!(
            netns_scope(None, &[Some("net:[4026531840]".into())]),
            NetNamespaceScope::Unknown
        );
        // No readable host reference to compare against.
        assert_eq!(
            netns_scope(Some("net:[4026532508]"), &[None, None]),
            NetNamespaceScope::Unknown
        );
        assert_eq!(
            netns_scope(Some("net:[4026532508]"), &[]),
            NetNamespaceScope::Unknown
        );
    }

    #[test]
    fn this_test_process_is_in_the_host_namespace() {
        // The test binary runs on the host (or in the CI container), which is
        // the reference namespace, so its own counters are not attributable
        // to any server.
        assert_eq!(pid_netns_scope(std::process::id()), NetNamespaceScope::Host);
        // A pid that cannot exist has no readable namespace link.
        assert_eq!(pid_netns_scope(u32::MAX), NetNamespaceScope::Unknown);
        // An unreadable link (another process's namespace needs ptrace access)
        // fails safe as Unknown, never as "isolated": the agent runs as root
        // and can read container pids, an unprivileged context must not
        // attribute host counters to a server.
        assert_eq!(
            netns_scope(None, &[read_netns_link(std::process::id())]),
            NetNamespaceScope::Unknown
        );
    }

    #[tokio::test]
    async fn host_networked_container_reports_no_throughput() {
        // The test process shares the host namespace, exactly like a
        // container started with host networking: a cgroup whose first pid
        // is us must yield no network numbers.
        let dir = tempfile::tempdir().unwrap();
        tokio::fs::write(
            dir.path().join("cgroup.procs"),
            format!("{}\n", std::process::id()),
        )
        .await
        .unwrap();
        assert_eq!(
            read_network_io(dir.path().to_str().unwrap()).await,
            None,
            "host-network counters must not be attributed to one server"
        );
    }
}
