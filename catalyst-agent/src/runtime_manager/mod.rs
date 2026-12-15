use std::collections::{HashMap, HashSet};
use std::fs::{self, File};
use std::net::Ipv4Addr;
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant, SystemTime};

use containerd_client::services::v1::GetImageRequest;
use containerd_client::services::v1::SubscribeRequest;
use containerd_client::services::v1::container::Runtime;
use containerd_client::services::v1::containers_client::ContainersClient;
use containerd_client::services::v1::content_client::ContentClient;
use containerd_client::services::v1::events_client::EventsClient;
use containerd_client::services::v1::images_client::ImagesClient;
use containerd_client::services::v1::snapshots::snapshots_client::SnapshotsClient;
use containerd_client::services::v1::snapshots::{
    MountsRequest, PrepareSnapshotRequest, RemoveSnapshotRequest,
};
use containerd_client::services::v1::tasks_client::TasksClient;
use containerd_client::services::v1::version_client::VersionClient;
use containerd_client::services::v1::{
    Container, CreateContainerRequest, DeleteContainerRequest, GetContainerRequest, InfoRequest,
    ListContainersRequest, ReadContentRequest,
};
use containerd_client::services::v1::{
    CreateTaskRequest, DeleteTaskRequest, ExecProcessRequest, KillRequest as TaskKillRequest,
    StartRequest, WaitRequest,
};
use containerd_client::with_namespace;
use prost_types::Any;
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::Command;
use tokio::sync::{Mutex, RwLock};
use tokio::task::spawn_blocking;
use tonic::Request;
use tracing::{debug, error, info, warn};

use nix::errno::Errno;
use nix::fcntl::{FcntlArg, OFlag, fcntl};
use nix::sys::signal::{Signal, kill};
use nix::sys::stat::Mode;
use nix::unistd::Pid;
use nix::unistd::mkfifo;

/// Guard that reliably kills a `ctr events` child process on Drop.
/// Uses raw SIGKILL via libc so cleanup works even when the tokio
/// reactor is already shut down (e.g. during agent termination).
pub struct CtrChildGuard {
    child: tokio::process::Child,
}

impl CtrChildGuard {
    pub fn pid(&self) -> Option<u32> {
        self.child.id()
    }

    pub fn into_lines(
        mut self,
    ) -> (
        Self,
        tokio::io::Lines<BufReader<tokio::process::ChildStdout>>,
    ) {
        let stdout = self
            .child
            .stdout
            .take()
            .expect("ctr events stdout should be available at guard creation");
        let reader = BufReader::new(stdout);
        (self, reader.lines())
    }

    /// Explicitly kill the child and wait for it to exit.
    pub async fn kill_and_wait(&mut self) {
        if let Some(pid) = self.child.id() {
            let _ = kill(Pid::from_raw(pid as i32), Signal::SIGKILL);
        }
        let _ = self.child.wait().await;
    }
}

impl Drop for CtrChildGuard {
    fn drop(&mut self) {
        if let Some(pid) = self.child.id() {
            let _ = kill(Pid::from_raw(pid as i32), Signal::SIGKILL);
        }
    }
}

use crate::errors::{AgentError, AgentResult};
use crate::firewall_manager::FirewallManager;

const RUNTIME_NAME: &str = "io.containerd.runc.v2";
const SPEC_TYPE_URL: &str = "types.containerd.io/opencontainers/runtime-spec/1/Spec";
const MAX_LOG_SIZE: u64 = 10 * 1024 * 1024; // 10MB per file

/// Tracks CPU usage samples per container to compute real percentage over time
pub struct CpuTracker {
    samples: Mutex<HashMap<String, (u64, Instant)>>,
}

impl Default for CpuTracker {
    fn default() -> Self {
        Self::new()
    }
}

impl CpuTracker {
    pub fn new() -> Self {
        Self {
            samples: Mutex::new(HashMap::new()),
        }
    }

    pub async fn get_percent(&self, container_id: &str, cgroup_path: &str) -> f64 {
        let usage_usec = match read_cgroup_cpu_usage(cgroup_path).await {
            Some(u) => u,
            None => return 0.0,
        };
        let now = Instant::now();
        let mut samples = self.samples.lock().await;
        let percent = match samples.get(container_id) {
            Some((prev_usage, prev_time)) => {
                let elapsed = now.duration_since(*prev_time).as_micros() as f64;
                let delta = (usage_usec.saturating_sub(*prev_usage)) as f64;
                if elapsed > 0.0 {
                    (delta / elapsed) * 100.0
                } else {
                    0.0
                }
            }
            None => 0.0,
        };
        samples.insert(container_id.to_string(), (usage_usec, now));
        let max_cpus = std::thread::available_parallelism()
            .map(|n| n.get())
            .unwrap_or(1) as f64;
        percent.clamp(0.0, 100.0 * max_cpus)
    }

    /// Drop the sample for a removed container. Without this the map grows
    /// forever on nodes with installer churn (catalyst-installer-* IDs).
    pub async fn remove(&self, container_id: &str) {
        self.samples.lock().await.remove(container_id);
    }
}

/// Device access profiles for container security
/// Each profile defines which devices the container can access
#[derive(Debug, Clone)]
pub struct DeviceProfile {
    pub devices: Vec<serde_json::Value>,
}

impl DeviceProfile {
    /// Minimal profile - only null device
    #[allow(dead_code)]
    pub fn minimal() -> Self {
        Self {
            devices: vec![
                serde_json::json!({"allow": false, "access": "rwm"}),
                serde_json::json!({"allow": true, "type": "c", "major": 1, "minor": 3, "access": "r"}),
            ],
        }
    }

    /// Standard profile - common devices for most game servers
    pub fn standard() -> Self {
        Self {
            devices: vec![
                serde_json::json!({"allow": false, "access": "rwm"}),
                serde_json::json!({"allow": true, "type": "c", "major": 1, "minor": 3, "access": "rwm"}),
                serde_json::json!({"allow": true, "type": "c", "major": 1, "minor": 5, "access": "rwm"}),
                serde_json::json!({"allow": true, "type": "c", "major": 1, "minor": 8, "access": "rwm"}),
                serde_json::json!({"allow": true, "type": "c", "major": 1, "minor": 9, "access": "rwm"}),
                serde_json::json!({"allow": true, "type": "c", "major": 5, "minor": 0, "access": "rwm"}),
                serde_json::json!({"allow": true, "type": "c", "major": 5, "minor": 1, "access": "rwm"}),
            ],
        }
    }

    /// GPU profile - includes GPU device access
    #[allow(dead_code)]
    pub fn gpu() -> Self {
        let mut standard = Self::standard();
        // Add NVIDIA GPU devices (typically /dev/nvidia*)
        standard
            .devices
            .push(serde_json::json!({"allow": true, "type": "c", "major": 195, "access": "rwm"}));
        standard
            .devices
            .push(serde_json::json!({"allow": true, "type": "c", "major": 506, "access": "rwm"}));
        standard
    }

    /// Extended profile - for servers that need more device access
    #[allow(dead_code)]
    pub fn extended() -> Self {
        let mut standard = Self::standard();
        // Add additional common devices
        standard.devices.push(serde_json::json!({"allow": true, "type": "c", "major": 10, "minor": 200, "access": "rwm"})); // NVIDIA control device
        standard.devices.push(serde_json::json!({"allow": true, "type": "c", "major": 10, "minor": 222, "access": "rwm"})); // NVIDIA device
        standard
    }

    /// Get device profile by name
    #[allow(dead_code)]
    pub fn from_name(name: &str) -> Self {
        match name.to_lowercase().as_str() {
            "minimal" => Self::minimal(),
            "gpu" => Self::gpu(),
            "extended" => Self::extended(),
            _ => Self::standard(), // Default to standard
        }
    }
}

// CNI plugin directories to search as fallback, in order of preference
// Fedora/RHEL install to /usr/libexec/cni, others typically use /opt/cni/bin
const CNI_FALLBACK_BIN_DIRS: &[&str] = &["/usr/libexec/cni", "/usr/lib/cni"];

const PORT_FWD_STATE_PREFIX: &str = "catalyst-";
const MAX_CONTENT_BLOB_SIZE: usize = 100 * 1024 * 1024; // 100MB

#[derive(serde::Serialize, serde::Deserialize)]
struct PortForwardState {
    container_ip: String,
    forwards: Vec<PortForward>,
}

#[derive(Clone, serde::Serialize, serde::Deserialize)]
struct PortForward {
    host_port: u16,
    container_port: u16,
}

/// Parameters for creating a container
pub struct ContainerConfig<'a> {
    pub container_id: &'a str,
    pub server_id: &'a str,
    pub image: &'a str,
    pub startup_command: &'a str,
    pub env: &'a HashMap<String, String>,
    pub memory_mb: u64,
    /// Advertised allocation (Wings MemoryReservation). 0 = omit.
    pub memory_reservation_mb: u64,
    pub swap_mb: u64,
    pub cpu_cores: u64,
    /// Canonical CPU set the container is pinned to (`"0-3,6"`), written to
    /// OCI `linux.resources.cpu.cpus` and enforced by the cpuset controller.
    /// None = no pinning. Additive: an older panel never sends it.
    pub cpu_affinity: Option<&'a str>,
    pub io_weight: u64,
    pub data_dir: &'a str,
    pub port: u16,
    pub port_bindings: &'a HashMap<u16, u16>,
    pub network_mode: Option<&'a str>,
    pub network_ip: Option<&'a str>,
}

struct ContainerIo {
    _stdin_fifo: PathBuf,
    _stdout_file: PathBuf,
    _stderr_file: PathBuf,
    stdin_writer: Option<File>,
}

#[derive(Debug, Clone)]
pub struct ContainerInfo {
    pub id: String,
    pub names: String,
    pub managed: bool,
    pub status: String,
    pub command: String,
    pub image: String,
    pub labels: HashMap<String, String>,
    /// Task state as observed by the listing's per-container task lookup.
    /// `Unknown` means containerd did not answer (deadline, transport error):
    /// nothing may be concluded from it (#440).
    pub liveness: ContainerLiveness,
    /// Exit status reported by the same lookup for a stopped task.
    pub exit_code: Option<i32>,
}

/// Task state of a container, three-valued so a failed lookup cannot be
/// mistaken for a confirmed exit (#440).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ContainerLiveness {
    /// containerd reports the task's init process as running.
    Running,
    /// containerd reports no live task: exited, or never started.
    Stopped,
    /// The lookup failed (deadline, unavailable service, other RPC error).
    Unknown,
}

impl ContainerLiveness {
    /// Only an affirmative answer may drive a state report or recovery.
    pub fn is_running(self) -> Option<bool> {
        match self {
            Self::Running => Some(true),
            Self::Stopped => Some(false),
            Self::Unknown => None,
        }
    }
}

/// What a Force Kill observed from containerd (#442). A kill that found no
/// task, one whose request failed and one that killed the task are three
/// different outcomes; the panel must not be told "killed, exit 137" for
/// the first two.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ForceKillOutcome {
    /// containerd answered NotFound for the kill request: the task was
    /// already gone, so nothing was killed.
    pub task_missing: bool,
    /// Exit status containerd reported for the task, when it reported one.
    pub exit_code: Option<i32>,
    /// Runtime errors that did not stop the cleanup (kill request, exit
    /// status lookup, task delete).
    pub errors: Vec<String>,
}

/// Inspected OCI-derived configuration from an existing container.
#[derive(Debug, Clone, Default)]
pub struct ContainerInspectInfo {
    pub network_mode: String, // "host" or "bridge"
    pub memory_limit_bytes: i64,
    pub cpu_quota: i64,
    pub cpu_period: i64,
    /// CPU pin (cpuset) the container was created with, canonical form.
    /// Read back from the spec so an imported container keeps its pin.
    pub cpu_cpus: Option<String>,
    pub startup_command: String,    // process.args joined as string
    pub env_var_names: Vec<String>, // env var NAMES only (not values, for security)
}

#[derive(Debug)]
pub struct ContainerStats {
    pub container_id: String,
    pub container_name: String,
    pub cpu_percent: String,
    pub memory_usage: String,
    pub net_io: String,
    pub block_io: String,
    /// Raw network bytes (rx, tx) — cumulative counters.
    pub network_rx_bytes: u64,
    pub network_tx_bytes: u64,
    /// Where the network counters came from (#444): a container on host
    /// networking has no counters of its own, so both are reported as 0 with
    /// `Host` telling the panel the node totals are not this server's.
    pub network_scope: NetNamespaceScope,
    /// Raw block I/O bytes (read, write) — cumulative counters.
    pub block_read_bytes: u64,
    pub block_write_bytes: u64,
    /// Cumulative CFS throttle counters from cpu.stat (cgroup v2):
    /// (nr_periods, nr_throttled, throttled_usec). None on v1.
    pub cpu_throttling: Option<(u64, u64, u64)>,
}

/// Log stream providing async file handles for stdout/stderr
pub struct LogStream {
    pub stdout: Option<tokio::fs::File>,
    pub stderr: Option<tokio::fs::File>,
    container_id: String,
}

impl LogStream {
    pub fn container_id(&self) -> &str {
        &self.container_id
    }
}

/// Streaming event receiver from containerd events API
pub struct EventStream {
    pub receiver: tonic::Streaming<containerd_client::types::Envelope>,
}

const INSTALLER_CLEANUP_RPC_TIMEOUT: Duration = Duration::from_secs(3);
const INSTALLER_CLEANUP_WAIT_TIMEOUT: Duration = Duration::from_secs(3);

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum InstallerCleanupOperation {
    TaskKill,
    TaskWait,
    TaskDelete,
    ContainerDelete,
    SnapshotRemove,
    IoDirRemove,
}

impl InstallerCleanupOperation {
    fn context(self) -> (&'static str, &'static str) {
        match self {
            Self::TaskKill => ("task", "kill"),
            Self::TaskWait => ("task", "wait"),
            Self::TaskDelete => ("task", "delete"),
            Self::ContainerDelete => ("container", "delete"),
            Self::SnapshotRemove => ("snapshot", "remove"),
            Self::IoDirRemove => ("I/O directory", "remove"),
        }
    }
}

/// Whether an RPC response already establishes the state cleanup needs.
///
/// containerd normally maps missing resources to `NotFound`, but runc/shim
/// errors can arrive as `Unknown` or `FailedPrecondition`. In contrast, an
/// `Unavailable` response says nothing about the resource and must remain an
/// error even if a transport message happens to contain "not found".
fn installer_cleanup_status_is_complete(
    operation: InstallerCleanupOperation,
    status: &tonic::Status,
) -> bool {
    let message = status.message().to_ascii_lowercase();

    // An unknown snapshotter is not the same as an absent snapshot: the
    // snapshot may still be present and needs a later retry.
    if operation == InstallerCleanupOperation::SnapshotRemove
        && message.contains("snapshotter")
        && (message.contains("not found") || message.contains("does not exist"))
    {
        return false;
    }

    if status.code() == tonic::Code::NotFound {
        return true;
    }

    if matches!(
        status.code(),
        tonic::Code::Unknown | tonic::Code::Internal | tonic::Code::FailedPrecondition
    ) && (message.contains("not found")
        || message.contains("does not exist")
        || message.contains("no such task")
        || message.contains("no such container")
        || message.contains("no such snapshot"))
    {
        return true;
    }

    // SIGKILL after an installer has exited is successful for cleanup's
    // purposes. A delete, however, must really remove the stopped task, so
    // this terminal-process response is benign only for kill and wait.
    matches!(
        operation,
        InstallerCleanupOperation::TaskKill | InstallerCleanupOperation::TaskWait
    ) && matches!(
        status.code(),
        tonic::Code::Unknown | tonic::Code::FailedPrecondition
    ) && (message.contains("process already finished")
        || (operation == InstallerCleanupOperation::TaskKill
            && message.contains("task is not running")))
}

#[derive(Default)]
struct InstallerCleanupFailures {
    messages: Vec<String>,
}

impl InstallerCleanupFailures {
    fn push(&mut self, operation: InstallerCleanupOperation, detail: String) {
        let (resource, action) = operation.context();
        let message = format!("{resource} {action}: {detail}");
        error!("Installer cleanup {message}");
        self.messages.push(message);
    }

    fn grpc(&mut self, operation: InstallerCleanupOperation, status: tonic::Status) {
        if installer_cleanup_status_is_complete(operation, &status) {
            return;
        }
        // Deliberately exclude Status's Debug representation and metadata:
        // cleanup errors need actionable diagnostics, not credentials or other
        // transport headers. Resource/action context is supplied separately.
        self.push(
            operation,
            format!("containerd {:?}: {}", status.code(), status.message()),
        );
    }

    fn timeout(&mut self, operation: InstallerCleanupOperation, duration: Duration) {
        self.push(operation, format!("timed out after {duration:?}"));
    }

    fn io(&mut self, error: std::io::Error) {
        if error.kind() == std::io::ErrorKind::NotFound {
            return;
        }
        // Do not include the host path; std::io::Error already supplies the
        // actionable OS reason without exposing the console directory layout.
        self.push(InstallerCleanupOperation::IoDirRemove, error.to_string());
    }

    fn finish(self) -> AgentResult<()> {
        if self.messages.is_empty() {
            Ok(())
        } else {
            Err(AgentError::ContainerError(format!(
                "installer cleanup incomplete: {}",
                self.messages.join("; ")
            )))
        }
    }
}

/// Installer container handle for interactive install scripts
pub struct InstallerHandle {
    pub(crate) container_id: String,
    namespace: String,
    channel: tonic::transport::Channel,
    pub stdout_path: PathBuf,
    pub stderr_path: PathBuf,
    console_log_dir: PathBuf,
    // Keep containerd's FIFO reader from blocking forever waiting for a writer.
    _stdin: File,
}

impl InstallerHandle {
    pub async fn wait(&self) -> AgentResult<i32> {
        let mut tasks = TasksClient::new(self.channel.clone());
        let req = WaitRequest {
            container_id: self.container_id.clone(),
            ..Default::default()
        };
        let req = with_namespace!(req, &self.namespace);
        let resp = tasks.wait(req).await.map_err(grpc_err)?;
        Ok(resp.into_inner().exit_status as i32)
    }

    pub async fn cleanup(&self) -> AgentResult<()> {
        // Full-stack teardown mirroring remove_container's order. Every stage
        // runs even when an earlier one fails, and every RPC is individually
        // bounded so this can be used on both successful and failed installs.
        // Repeating cleanup is safe: already-absent resources are successful.
        //
        // NOTE: CNI teardown must run BEFORE this call while the task netns
        // is still alive (teardown_cni_network issues DEL against the live
        // netns; after the task is deleted only the lease-file fallback
        // remains). Callers must call teardown_cni_network first.
        let mut failures = InstallerCleanupFailures::default();
        let mut tasks = TasksClient::new(self.channel.clone());

        let kill_req = TaskKillRequest {
            container_id: self.container_id.clone(),
            signal: 9,
            all: true,
            ..Default::default()
        };
        let kill_req = with_namespace!(kill_req, &self.namespace);
        match tokio::time::timeout(INSTALLER_CLEANUP_RPC_TIMEOUT, tasks.kill(kill_req)).await {
            Ok(Ok(_)) => {}
            Ok(Err(status)) => failures.grpc(InstallerCleanupOperation::TaskKill, status),
            Err(_) => failures.timeout(
                InstallerCleanupOperation::TaskKill,
                INSTALLER_CLEANUP_RPC_TIMEOUT,
            ),
        }

        // Do not depend indefinitely on Wait: some shims return Unavailable,
        // and a wedged shim may never answer. After the bounded wait, Delete
        // is still attempted and provides an independent, bounded check that
        // the task has terminated (containerd rejects deletion of a live task).
        // Its concrete outcome is retained alongside any wait failure.
        let wait_req = WaitRequest {
            container_id: self.container_id.clone(),
            ..Default::default()
        };
        let wait_req = with_namespace!(wait_req, &self.namespace);
        match tokio::time::timeout(INSTALLER_CLEANUP_WAIT_TIMEOUT, tasks.wait(wait_req)).await {
            Ok(Ok(_)) => {}
            Ok(Err(status)) => failures.grpc(InstallerCleanupOperation::TaskWait, status),
            Err(_) => failures.timeout(
                InstallerCleanupOperation::TaskWait,
                INSTALLER_CLEANUP_WAIT_TIMEOUT,
            ),
        }

        let delete_req = DeleteTaskRequest {
            container_id: self.container_id.clone(),
        };
        let delete_req = with_namespace!(delete_req, &self.namespace);
        match tokio::time::timeout(INSTALLER_CLEANUP_RPC_TIMEOUT, tasks.delete(delete_req)).await {
            Ok(Ok(_)) => {}
            Ok(Err(status)) => failures.grpc(InstallerCleanupOperation::TaskDelete, status),
            Err(_) => failures.timeout(
                InstallerCleanupOperation::TaskDelete,
                INSTALLER_CLEANUP_RPC_TIMEOUT,
            ),
        }

        let mut containers = ContainersClient::new(self.channel.clone());
        let delete_req = DeleteContainerRequest {
            id: self.container_id.clone(),
        };
        let delete_req = with_namespace!(delete_req, &self.namespace);
        match tokio::time::timeout(INSTALLER_CLEANUP_RPC_TIMEOUT, containers.delete(delete_req))
            .await
        {
            Ok(Ok(_)) => {}
            Ok(Err(status)) => failures.grpc(InstallerCleanupOperation::ContainerDelete, status),
            Err(_) => failures.timeout(
                InstallerCleanupOperation::ContainerDelete,
                INSTALLER_CLEANUP_RPC_TIMEOUT,
            ),
        }

        let mut snaps = SnapshotsClient::new(self.channel.clone());
        let remove_req = RemoveSnapshotRequest {
            snapshotter: "overlayfs".to_string(),
            key: format!("{}-snap", self.container_id),
        };
        let remove_req = with_namespace!(remove_req, &self.namespace);
        match tokio::time::timeout(INSTALLER_CLEANUP_RPC_TIMEOUT, snaps.remove(remove_req)).await {
            Ok(Ok(_)) => {}
            Ok(Err(status)) => failures.grpc(InstallerCleanupOperation::SnapshotRemove, status),
            Err(_) => failures.timeout(
                InstallerCleanupOperation::SnapshotRemove,
                INSTALLER_CLEANUP_RPC_TIMEOUT,
            ),
        }

        let io_dir = self.console_log_dir.join(&self.container_id);
        match tokio::time::timeout(
            INSTALLER_CLEANUP_RPC_TIMEOUT,
            tokio::fs::remove_dir_all(&io_dir),
        )
        .await
        {
            Ok(Ok(())) => {}
            Ok(Err(error)) => failures.io(error),
            Err(_) => failures.timeout(
                InstallerCleanupOperation::IoDirRemove,
                INSTALLER_CLEANUP_RPC_TIMEOUT,
            ),
        }

        failures.finish()
    }
}

/// Configuration for constructing a [`ContainerdRuntime`].
pub struct ContainerdRuntimeConfig {
    /// Path to the containerd gRPC socket.
    pub socket_path: PathBuf,
    /// Containerd namespace used for all operations.
    pub namespace: String,
    /// DNS servers injected into container `/etc/resolv.conf`.
    pub dns_servers: Vec<String>,
    /// Directory for container console I/O (stdout/stderr FIFOs and log files).
    pub console_log_dir: PathBuf,
    /// Directory for CNI result/state files and port-forward state.
    pub cni_results_dir: PathBuf,
    /// Directory used by the host-local IPAM plugin for lease storage.
    pub cni_data_dir: PathBuf,
    /// Directory where CNI network configuration files are stored.
    pub cni_dir: PathBuf,
    /// Directory where CNI plugin binaries are installed.
    pub cni_bin_dir: PathBuf,
    /// Bridge interface name for the default NAT network.
    pub cni_bridge_name: String,
    /// Subnet for the default bridge NAT network.
    pub cni_bridge_subnet: String,
    /// Whether panel-requested `networkMode: "host"` is permitted.
    /// Default false: host mode shares the node's network namespace.
    pub allow_host_network: bool,
}

#[derive(Clone)]
pub struct ContainerdRuntime {
    namespace: String,
    channel: tonic::transport::Channel,
    container_io: Arc<Mutex<HashMap<String, ContainerIo>>>,
    dns_servers: Vec<String>,
    cpu_tracker: Arc<CpuTracker>,
    cgroup_paths: Arc<RwLock<HashMap<String, String>>>,
    container_list_cache: Arc<RwLock<(Vec<ContainerInfo>, Instant)>>,
    /// Directory for container console I/O (stdout/stderr FIFOs and log files).
    console_log_dir: PathBuf,
    /// Directory for CNI result/state files and port-forward state.
    cni_results_dir: PathBuf,
    /// Directory used by the host-local IPAM plugin for lease storage.
    cni_data_dir: PathBuf,
    /// Directory where CNI network configuration files are stored.
    cni_dir: PathBuf,
    /// Directory where CNI plugin binaries are installed.
    cni_bin_dir: PathBuf,
    /// Bridge interface name for the default NAT network.
    cni_bridge_name: String,
    /// Subnet for the default bridge NAT network.
    cni_bridge_subnet: String,
    /// Whether panel-requested `networkMode: "host"` is permitted.
    /// Shared so the panel can flip the node policy at runtime
    /// (set_host_network) without an agent restart.
    allow_host_network: Arc<AtomicBool>,
    /// Error reporting sink installed by main.rs so non-fatal runtime errors
    /// (e.g. firewall rule failures) reach the panel's System Errors page.
    error_sink: Arc<std::sync::RwLock<Option<crate::error_reporter::ErrorSink>>>,
}

pub mod cni_network;
pub mod container_ops;
pub mod helpers;

pub use helpers::{
    NetNamespaceScope, calculate_ip_range_from_subnet, create_fifo, detect_default_route_interface,
    detect_host_network, discover_cni_bin_dir, find_container_cgroup, get_container_pids, grpc_err,
    is_not_found, load_named_cni_plugin_config, open_fifo_rdwr, parse_ctr_event_line, parse_signal,
    pid_netns_scope, read_block_io, read_cgroup_cpu_throttling, read_cgroup_cpu_usage,
    read_cgroup_memory, read_cgroup_memory_limit, read_cgroup_oom_kills, read_network_io,
    resolve_cni_plugin_path, rotate_logs, set_dir_perms, write_container_bind_file,
};
pub use image_and_spec::{
    MAX_CPU_CORES, MAX_MEMORY_MB, base_mounts, build_installer_env, default_seccomp_profile,
    detect_install_interpreter, installer_capabilities, installer_namespaces, masked_paths,
    readonly_paths,
};
pub mod image_and_spec;

impl ContainerdRuntime {
    pub async fn new(config: ContainerdRuntimeConfig) -> AgentResult<Self> {
        ensure_state_dirs(&config)?;

        let channel = containerd_client::connect(&config.socket_path)
            .await
            .map_err(|e| {
                AgentError::ContainerError(format!(
                    "Failed to connect to containerd at {}: {}",
                    config.socket_path.display(),
                    e
                ))
            })?;
        info!(
            "Connected to containerd at {}",
            config.socket_path.display()
        );
        info!(
            "DNS servers configured for containers: {:?}",
            config.dns_servers
        );
        info!("Console log dir: {}", config.console_log_dir.display());
        info!("CNI results dir: {}", config.cni_results_dir.display());
        info!("CNI data dir: {}", config.cni_data_dir.display());
        info!("CNI config dir: {}", config.cni_dir.display());
        info!(
            "CNI bridge: {} ({})",
            config.cni_bridge_name, config.cni_bridge_subnet
        );
        Ok(Self {
            namespace: config.namespace,
            channel,
            container_io: Arc::new(Mutex::new(HashMap::new())),
            dns_servers: config.dns_servers,
            cpu_tracker: Arc::new(CpuTracker::new()),
            cgroup_paths: Arc::new(RwLock::new(HashMap::new())),
            container_list_cache: Arc::new(RwLock::new((
                Vec::new(),
                Instant::now() - Duration::from_secs(10),
            ))),
            console_log_dir: config.console_log_dir,
            cni_results_dir: config.cni_results_dir,
            cni_data_dir: config.cni_data_dir,
            cni_dir: config.cni_dir,
            cni_bin_dir: config.cni_bin_dir,
            cni_bridge_name: config.cni_bridge_name,
            cni_bridge_subnet: config.cni_bridge_subnet,
            allow_host_network: Arc::new(AtomicBool::new(config.allow_host_network)),
            error_sink: Arc::new(std::sync::RwLock::new(None)),
        })
    }

    /// Test-only constructor: builds a runtime whose gRPC channel is lazy and
    /// never connects, so integration tests can exercise WebSocket/supervision
    /// behaviour without a containerd daemon.
    #[doc(hidden)]
    pub fn test_stub(config: ContainerdRuntimeConfig) -> AgentResult<Self> {
        ensure_state_dirs(&config)?;
        let channel = tonic::transport::Endpoint::from_static("http://127.0.0.1:1").connect_lazy();
        Ok(Self {
            namespace: config.namespace,
            channel,
            container_io: Arc::new(Mutex::new(HashMap::new())),
            dns_servers: config.dns_servers,
            cpu_tracker: Arc::new(CpuTracker::new()),
            cgroup_paths: Arc::new(RwLock::new(HashMap::new())),
            container_list_cache: Arc::new(RwLock::new((
                Vec::new(),
                Instant::now() - Duration::from_secs(10),
            ))),
            console_log_dir: config.console_log_dir,
            cni_results_dir: config.cni_results_dir,
            cni_data_dir: config.cni_data_dir,
            cni_dir: config.cni_dir,
            cni_bin_dir: config.cni_bin_dir,
            cni_bridge_name: config.cni_bridge_name,
            cni_bridge_subnet: config.cni_bridge_subnet,
            allow_host_network: Arc::new(AtomicBool::new(config.allow_host_network)),
            error_sink: Arc::new(std::sync::RwLock::new(None)),
        })
    }

    /// Install the error reporting sink (called once by main.rs after the
    /// WebSocketHandler exists). Errors reported before installation are only
    /// logged locally.
    pub fn set_error_sink(&self, sink: crate::error_reporter::ErrorSink) {
        *self.error_sink.write().unwrap() = Some(sink);
    }

    /// Whether panel-requested `networkMode: "host"` is currently permitted.
    pub fn allow_host_network(&self) -> bool {
        self.allow_host_network.load(Ordering::Relaxed)
    }

    /// Flip the host-networking policy for the running agent. Persistence to
    /// config.toml is handled by the caller; this only changes live behaviour.
    pub fn set_allow_host_network(&self, allowed: bool) {
        self.allow_host_network.store(allowed, Ordering::Relaxed);
    }

    /// Report a non-fatal runtime error through the sink (if installed).
    /// Synchronous and cheap — the sink spawns async delivery itself.
    pub fn report_runtime_error(
        &self,
        level: crate::error_reporter::ErrorLevel,
        component: &str,
        message: String,
        metadata: Option<serde_json::Value>,
    ) {
        if let Some(sink) = self.error_sink.read().unwrap().as_ref() {
            sink(level, component.to_string(), message, metadata);
        }
    }
}

/// Parsed container event from one line of `ctr events` output.
#[derive(Debug, Clone)]
pub struct CtrEvent {
    pub topic: String,
    pub container_id: String,
}

/// Create the directories the agent owns: console logs and CNI state.
///
/// `cni_results_dir` is not created by the host-local IPAM plugin, and teardown
/// reads those state files to release the lease and the port forwards. On a
/// fresh install the directory was missing, every write failed silently and
/// stopping a server left a stale lease plus its DNAT/MASQUERADE rules behind
/// (issue #310).
pub(crate) fn ensure_state_dirs(config: &ContainerdRuntimeConfig) -> AgentResult<()> {
    for dir in [
        &config.console_log_dir,
        &config.cni_results_dir,
        &config.cni_data_dir,
    ] {
        fs::create_dir_all(dir).map_err(|e| {
            AgentError::ContainerError(format!(
                "Failed to create state dir {}: {}",
                dir.display(),
                e
            ))
        })?;
    }
    Ok(())
}

#[cfg(test)]
mod installer_cleanup_tests {
    use super::*;
    use tonic::{Code, Status};

    const ALL_OPERATIONS: [InstallerCleanupOperation; 6] = [
        InstallerCleanupOperation::TaskKill,
        InstallerCleanupOperation::TaskWait,
        InstallerCleanupOperation::TaskDelete,
        InstallerCleanupOperation::ContainerDelete,
        InstallerCleanupOperation::SnapshotRemove,
        InstallerCleanupOperation::IoDirRemove,
    ];

    #[test]
    fn missing_resources_make_retries_successful() {
        for operation in ALL_OPERATIONS {
            assert!(installer_cleanup_status_is_complete(
                operation,
                &Status::not_found("resource not found")
            ));
            assert!(installer_cleanup_status_is_complete(
                operation,
                &Status::unknown("runc: resource does not exist")
            ));
        }

        for operation in [
            InstallerCleanupOperation::TaskKill,
            InstallerCleanupOperation::TaskWait,
        ] {
            assert!(installer_cleanup_status_is_complete(
                operation,
                &Status::failed_precondition("process already finished")
            ));
        }
    }

    #[test]
    fn transient_and_terminal_task_errors_are_not_absence() {
        for operation in ALL_OPERATIONS {
            assert!(!installer_cleanup_status_is_complete(
                operation,
                &Status::unavailable("transport unavailable: resolver not found")
            ));
        }
        assert!(!installer_cleanup_status_is_complete(
            InstallerCleanupOperation::TaskWait,
            &Status::unavailable("shim unavailable")
        ));
        assert!(!installer_cleanup_status_is_complete(
            InstallerCleanupOperation::TaskDelete,
            &Status::failed_precondition("process already finished")
        ));
        assert!(!installer_cleanup_status_is_complete(
            InstallerCleanupOperation::TaskDelete,
            &Status::failed_precondition("task is running")
        ));
    }

    #[test]
    fn unknown_snapshotter_is_not_an_absent_snapshot() {
        assert!(!installer_cleanup_status_is_complete(
            InstallerCleanupOperation::SnapshotRemove,
            &Status::not_found("snapshotter overlayfs not found")
        ));
        assert!(installer_cleanup_status_is_complete(
            InstallerCleanupOperation::SnapshotRemove,
            &Status::not_found("snapshot installer-snap not found")
        ));
    }

    #[test]
    fn failures_keep_every_resource_and_action_in_one_error() {
        let mut failures = InstallerCleanupFailures::default();
        failures.grpc(
            InstallerCleanupOperation::TaskKill,
            Status::unavailable("shim unavailable"),
        );
        failures.timeout(InstallerCleanupOperation::TaskWait, Duration::from_secs(3));
        failures.grpc(
            InstallerCleanupOperation::TaskDelete,
            Status::failed_precondition("task is running"),
        );
        failures.grpc(
            InstallerCleanupOperation::ContainerDelete,
            Status::internal("metadata locked"),
        );
        failures.grpc(
            InstallerCleanupOperation::SnapshotRemove,
            Status::data_loss("snapshot data damaged"),
        );
        failures.io(std::io::Error::new(
            std::io::ErrorKind::PermissionDenied,
            "permission denied",
        ));

        let error = failures.finish().expect_err("all failures are returned");
        let AgentError::ContainerError(message) = error else {
            panic!("cleanup must return one scalar container error");
        };
        for expected in [
            "task kill: containerd Unavailable: shim unavailable",
            "task wait: timed out after 3s",
            "task delete: containerd FailedPrecondition: task is running",
            "container delete: containerd Internal: metadata locked",
            "snapshot remove: containerd DataLoss: snapshot data damaged",
            "I/O directory remove: permission denied",
        ] {
            assert!(
                message.contains(expected),
                "missing {expected:?}: {message}"
            );
        }
        assert_eq!(message.matches("installer cleanup incomplete:").count(), 1);
    }

    #[test]
    fn benign_absence_and_io_not_found_do_not_fail_cleanup() {
        let mut failures = InstallerCleanupFailures::default();
        failures.grpc(
            InstallerCleanupOperation::TaskDelete,
            Status::not_found("task not found"),
        );
        failures.io(std::io::Error::from(std::io::ErrorKind::NotFound));
        assert!(failures.finish().is_ok());
    }

    #[test]
    fn aggregate_errors_do_not_include_rpc_metadata() {
        let mut metadata = tonic::metadata::MetadataMap::new();
        metadata.insert("authorization", "secret-token".parse().unwrap());
        let mut failures = InstallerCleanupFailures::default();
        failures.grpc(
            InstallerCleanupOperation::TaskKill,
            Status::with_metadata(Code::Unavailable, "transport failed", metadata),
        );

        let message = failures.finish().unwrap_err().to_string();
        assert!(message.contains("transport failed"));
        assert!(!message.contains("secret-token"));
        assert!(!message.contains("authorization"));
    }
}

#[cfg(test)]
mod state_dir_tests {
    use super::*;
    use std::path::PathBuf;

    fn test_config(root: &std::path::Path) -> ContainerdRuntimeConfig {
        ContainerdRuntimeConfig {
            socket_path: PathBuf::from("/run/containerd/containerd.sock"),
            namespace: "catalyst".to_string(),
            dns_servers: Vec::new(),
            console_log_dir: root.join("console"),
            cni_results_dir: root.join("cni/results"),
            cni_data_dir: root.join("cni/networks"),
            cni_dir: root.join("cni/net.d"),
            cni_bin_dir: root.join("cni/bin"),
            cni_bridge_name: "catalyst0".to_string(),
            cni_bridge_subnet: "10.42.0.0/16".to_string(),
            allow_host_network: false,
        }
    }

    #[test]
    fn creates_console_and_cni_state_dirs() {
        let root = std::env::temp_dir().join(format!(
            "catalyst-state-dirs-{}",
            std::process::id() as u64 * 1000 + 7
        ));
        let _ = fs::remove_dir_all(&root);
        let config = test_config(&root);

        ensure_state_dirs(&config).expect("state dirs are created");

        assert!(config.console_log_dir.is_dir());
        assert!(
            config.cni_results_dir.is_dir(),
            "results dir missing (#310)"
        );
        assert!(config.cni_data_dir.is_dir());
        // Idempotent: a second call on existing dirs must not fail.
        ensure_state_dirs(&config).expect("second call is a no-op");

        let _ = fs::remove_dir_all(&root);
    }
}

#[cfg(test)]
mod ctr_child_guard_tests {
    use super::*;

    #[tokio::test]
    async fn kill_and_wait_kills_and_reaps_the_child() {
        let child = tokio::process::Command::new("sh")
            .args(["-c", "exec sleep 30"])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("spawn sleep");
        let pid = child.id().expect("pid");
        let mut guard = CtrChildGuard { child };
        guard.kill_and_wait().await;
        assert!(
            !std::path::Path::new(&format!("/proc/{}", pid)).exists(),
            "child {} must be killed and reaped (no zombie)",
            pid
        );
    }
}
