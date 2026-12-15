//! Catalyst node agent library.
//!
//! The binary entry point lives in `main.rs`; keeping the implementation in a
//! library crate lets integration tests exercise supervision, the WebSocket
//! handshake state machine and background tasks in-process.

use nix::sys::signal::{kill, Signal};
use nix::unistd::Pid;
use std::sync::Arc;
use tokio::sync::{broadcast, RwLock};
use tokio::task::JoinSet;
use tracing::{error, info, warn};

pub mod atomic_write;
pub mod backup_crypto;
pub mod clock;
pub mod command_utils;
pub mod config;
pub mod config_parser;
pub mod error_reporter;
pub mod errors;
pub mod file_manager;
pub mod file_tunnel;
pub mod firewall_manager;
pub mod metrics;
pub mod net_utils;
pub mod network_manager;
pub mod ownership;
pub mod runtime_manager;
pub mod runtime_policy;
pub mod sftp_server;
pub mod shell_utils;
pub mod storage_manager;
pub mod supervision;
pub mod system_setup;
pub mod systemd_compat;
pub mod updater;
pub mod websocket_handler;

pub use config::AgentConfig;
pub use errors::{AgentError, AgentResult};
pub use file_manager::FileManager;
pub use file_tunnel::FileTunnelClient;
pub use firewall_manager::FirewallManager;
pub use metrics::AgentMetrics;
pub use network_manager::NetworkManager;
pub use runtime_manager::{ContainerdRuntime, ContainerdRuntimeConfig};
pub use storage_manager::StorageManager;
pub use system_setup::SystemSetup;
pub use websocket_handler::WebSocketHandler;

use supervision::supervise;

/// Catalyst Agent - Main application state
pub struct CatalystAgent {
    pub config: Arc<AgentConfig>,
    pub runtime: Arc<ContainerdRuntime>,
    pub ws_handler: Arc<WebSocketHandler>,
    pub file_manager: Arc<FileManager>,
    pub file_tunnel: Arc<FileTunnelClient>,
    pub storage_manager: Arc<StorageManager>,
    pub backend_connected: Arc<RwLock<bool>>,
    pub metrics: Arc<AgentMetrics>,
}

impl CatalystAgent {
    pub async fn new(config: AgentConfig) -> AgentResult<Self> {
        info!("Initializing Catalyst Agent v{}", env!("CARGO_PKG_VERSION"));

        let config = Arc::new(config);
        let metrics = Arc::new(AgentMetrics::new());

        // Update memory usage metric on startup
        metrics.update_memory_usage();

        let runtime_config = ContainerdRuntimeConfig {
            socket_path: config.containerd.socket_path.clone(),
            namespace: config.containerd.namespace.clone(),
            dns_servers: config.networking.dns_servers.clone(),
            console_log_dir: config.server.console_log_dir.clone(),
            cni_results_dir: config.containerd.cni_results_dir.clone(),
            cni_data_dir: config.containerd.cni_data_dir.clone(),
            cni_dir: config.containerd.cni_dir.clone(),
            cni_bin_dir: config.containerd.cni_bin_dir.clone(),
            cni_bridge_name: config.containerd.cni_bridge_name.clone(),
            cni_bridge_subnet: config.containerd.cni_bridge_subnet.clone(),
            allow_host_network: config.containerd.allow_host_network,
        };
        let runtime = Arc::new(ContainerdRuntime::new(runtime_config).await?);

        // Initialize firewall manager — loads persisted rule state from disk
        // so rules can be cleaned up even after agent restart.
        FirewallManager::init(&config.server.data_dir);

        // FileManager uses the same base data_dir as storage - servers are stored at {data_dir}/{server_uuid}
        let file_manager = Arc::new(FileManager::new(config.server.data_dir.clone()));
        let storage_manager = Arc::new(StorageManager::new(config.server.data_dir.clone()));
        let backend_connected = Arc::new(RwLock::new(false));
        let file_tunnel = Arc::new(FileTunnelClient::new(
            config.clone(),
            file_manager.clone(),
            backend_connected.clone(),
        ));

        // Release any stale CNI IPAM leases from containers that no longer exist
        // (e.g. containers that were running when the agent was killed).
        runtime.cleanup_stale_cni_leases().await;

        // Reap installer containers orphaned by a previous agent process
        // (kill/restart mid-install left them with no waiter and no monitor).
        let reaped = runtime.cleanup_stale_installers().await;
        if reaped > 0 {
            info!("Reaped {} stale installer container(s)", reaped);
        }

        let ws_handler = Arc::new(WebSocketHandler::new(
            config.clone(),
            runtime.clone(),
            file_manager.clone(),
            storage_manager.clone(),
            backend_connected.clone(),
        ));

        // Give layers without WS access (runtime manager, file tunnel) a way to
        // route non-fatal errors into the panel's System Errors page. The sink
        // keeps a Weak ref so it never creates a reference cycle.
        {
            let ws_weak = Arc::downgrade(&ws_handler);
            runtime.set_error_sink(Arc::new(
                move |level: crate::error_reporter::ErrorLevel,
                      component: String,
                      message: String,
                      metadata: Option<serde_json::Value>| {
                    if let Some(handler) = ws_weak.upgrade() {
                        tokio::spawn(async move {
                            handler
                                .report_error(level, &component, &message, None, metadata)
                                .await;
                        });
                    }
                },
            ));
        }
        {
            let ws_weak = Arc::downgrade(&ws_handler);
            file_tunnel.set_error_sink(Arc::new(
                move |level: crate::error_reporter::ErrorLevel,
                      component: String,
                      message: String,
                      metadata: Option<serde_json::Value>| {
                    if let Some(handler) = ws_weak.upgrade() {
                        tokio::spawn(async move {
                            handler
                                .report_error(level, &component, &message, None, metadata)
                                .await;
                        });
                    }
                },
            ));
        }

        Ok(Self {
            config,
            runtime,
            ws_handler,
            file_manager,
            file_tunnel,
            storage_manager,
            backend_connected,
            metrics,
        })
    }

    pub async fn run(&self, mut shutdown_rx: broadcast::Receiver<()>) -> AgentResult<()> {
        info!("Starting Catalyst Agent");

        // Loop mounts do not survive a host reboot, and nothing remounts an
        // image for a server that is not being started — without this the
        // server directory stays an empty mount point, so the file explorer and
        // SFTP report an empty server while the data sits in images/<uuid>.img.
        //
        // Background, and before the heal pass: a first-mount data migration can
        // take minutes, and the two passes must not mount the same image at
        // once. Heal then covers the images this pass just remounted.
        {
            let storage = self.storage_manager.clone();
            let ws = self.ws_handler.clone();
            tokio::spawn(async move {
                if let Err(e) = storage.remount_unmounted_images().await {
                    warn!("Storage remount on startup failed: {}", e);
                    ws.queue_startup_error(format!("Storage remount on startup failed: {}", e))
                        .await;
                }
                // Heal loop images whose file grew but ext4/loop capacity did
                // not. Safe to run while game servers are up (online resize2fs).
                if let Err(e) = storage.heal_mounted_images().await {
                    warn!("Storage heal on startup failed: {}", e);
                    ws.queue_startup_error(format!("Storage heal on startup failed: {}", e))
                        .await;
                }
            });
        }

        // One-time repair for server files created by earlier versions that
        // left them owned by root (issue #237). Background: chowning a large
        // tree must not delay startup; new writes are fixed inline from here.
        {
            let data_dir = self.config.server.data_dir.clone();
            let ws = self.ws_handler.clone();
            tokio::spawn(async move {
                if let Err(e) = crate::ownership::repair_existing_servers(&data_dir).await {
                    warn!("Ownership repair on startup failed: {}", e);
                    ws.queue_startup_error(format!("Ownership repair on startup failed: {}", e))
                        .await;
                }
            });
        }

        // Run an initial resource snapshot immediately (captures current usage at startup)
        if let Err(e) = self.ws_handler.send_resource_stats(None).await {
            warn!("Initial resource snapshot failed: {}", e);
        }

        let mut join_set = JoinSet::new();

        // Start periodic memory usage updates (every 30 seconds)
        {
            let metrics = self.metrics.clone();
            let mut shutdown = shutdown_rx.resubscribe();
            join_set.spawn(async move {
                let mut interval = tokio::time::interval(tokio::time::Duration::from_secs(30));
                interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
                loop {
                    tokio::select! {
                        _ = interval.tick() => {
                            metrics.update_memory_usage();
                        }
                        _ = shutdown.recv() => {
                            break;
                        }
                    }
                }
            });
        }

        // Background subsystems are independently supervised: a subsystem that
        // exits or fails (e.g. SFTP port already bound) is restarted with
        // backoff instead of taking the whole agent process down. Only a
        // shutdown signal (or a fatal init error before `run`) stops the agent.
        {
            let ws_handler = self.ws_handler.clone();
            let shutdown = shutdown_rx.resubscribe();
            join_set.spawn(supervise("websocket", shutdown, move || {
                let ws_handler = ws_handler.clone();
                async move {
                    if let Err(e) = ws_handler.connect_and_listen().await {
                        error!("WebSocket task exited: {}", e);
                        ws_handler
                            .report_error(
                                crate::error_reporter::ErrorLevel::Critical,
                                "agent:bootstrap",
                                &format!("WebSocket connection failed: {}", e),
                                None,
                                None,
                            )
                            .await;
                    }
                }
            }));
        }

        {
            let agent = self.clone_refs();
            let shutdown = shutdown_rx.resubscribe();
            join_set.spawn(async move {
                agent.start_health_monitoring(shutdown).await;
            });
        }

        {
            let file_tunnel = self.file_tunnel.clone();
            let shutdown = shutdown_rx.resubscribe();
            join_set.spawn(supervise("file_tunnel", shutdown, move || {
                let file_tunnel = file_tunnel.clone();
                async move {
                    file_tunnel.run().await;
                }
            }));
        }

        {
            let sftp_config = sftp_server::SftpConfig::from_agent_config(&self.config);
            if sftp_config.enabled {
                let port = sftp_config.port;
                let sftp_file_manager = self.file_manager.clone();
                let sftp_ws_handler = self.ws_handler.clone();
                let shutdown = shutdown_rx.resubscribe();
                join_set.spawn(supervise("sftp", shutdown, move || {
                    let sftp_config = sftp_config.clone();
                    let sftp_file_manager = sftp_file_manager.clone();
                    let sftp_ws_handler = sftp_ws_handler.clone();
                    async move {
                        if let Err(e) =
                            sftp_server::start_sftp_server(sftp_config, sftp_file_manager).await
                        {
                            error!("SFTP server error (port {}): {}", port, e);
                            sftp_ws_handler
                                .report_error(
                                    crate::error_reporter::ErrorLevel::Error,
                                    "agent:sftp_server",
                                    &e,
                                    None,
                                    None,
                                )
                                .await;
                        }
                    }
                }));
            } else {
                info!("SFTP server disabled — not starting");
            }
        }

        // Wait for a shutdown signal. Supervised subsystems never bring the
        // process down on their own; if a supervisor task itself is lost, log
        // it and keep the process alive for the remaining subsystems.
        loop {
            tokio::select! {
                _ = shutdown_rx.recv() => {
                    info!("Shutdown signal received");
                    break;
                }
                result = join_set.join_next(), if !join_set.is_empty() => {
                    match result {
                        Some(Ok(())) => warn!("A supervised task exited unexpectedly"),
                        Some(Err(e)) => {
                            if e.is_panic() {
                                error!("A supervisor task panicked: {}", e);
                            } else {
                                error!("A supervisor task was cancelled: {}", e);
                            }
                        }
                        None => {}
                    }
                }
            }
        }

        // Best-effort WebSocket close before aborting tasks so the backend
        // sees a clean disconnect instead of a dropped TCP connection.
        self.ws_handler.graceful_ws_close().await;

        // Explicitly abort all remaining tasks
        join_set.abort_all();

        // Wait for all tasks to finish (short bounded wait so shutdown can't hang)
        let shutdown_deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(3);
        while let Some(result) = join_set.join_next().await {
            if let Err(e) = result {
                if e.is_panic() {
                    error!("Task panicked during shutdown: {}", e);
                    // Buffered to disk if the socket is already down; delivered
                    // to the panel's System Errors page on the next boot.
                    self.ws_handler
                        .report_error(
                            crate::error_reporter::ErrorLevel::Error,
                            "agent:task_panic:shutdown",
                            &format!("Task panicked during shutdown: {}", e),
                            None,
                            None,
                        )
                        .await;
                }
            }
            if tokio::time::Instant::now() >= shutdown_deadline {
                warn!("Shutdown wait timed out; remaining tasks will be dropped");
                break;
            }
        }

        // Kill ctr events subprocess if still running.
        if let Some(ctr_pid) = *self.ws_handler.ctr_event_pid.lock().await {
            info!("Killing ctr events subprocess (PID {})", ctr_pid);
            let _ = kill(Pid::from_raw(ctr_pid as i32), Signal::SIGKILL);
            let _ = tokio::task::spawn_blocking(move || {
                let _ = nix::sys::wait::waitpid(Pid::from_raw(ctr_pid as i32), None);
            })
            .await;
        }

        // Do NOT tear down firewall rules for still-running containers on
        // graceful agent shutdown (SIGTERM/restart). Containers may keep
        // running under containerd; removing host firewall/NAT would cut
        // player traffic. Full uninstall paths can call remove_all_tracked.
        match self.runtime.list_containers().await {
            Ok(containers) if containers.iter().any(|c| c.managed) => {
                info!(
                    "Shutting down with managed containers still present — preserving firewall rules"
                );
            }
            Ok(_) => {
                info!("Shutting down with no managed containers — skipping firewall teardown");
            }
            Err(e) => {
                warn!(
                    "Could not list containers during shutdown ({}); leaving firewall rules in place",
                    e
                );
            }
        }

        Ok(())
    }

    async fn start_health_monitoring(&self, mut shutdown_rx: broadcast::Receiver<()>) {
        // Stats collection touches every running container. Skip missed ticks so
        // a slow collection never creates a catch-up storm that contends with
        // game workloads for CPU, cgroup I/O, and containerd RPC capacity.
        let interval_secs = self.config.agent.stats_interval_secs.max(1);
        let mut interval = tokio::time::interval(std::time::Duration::from_secs(interval_secs));
        interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        // The startup snapshot above is immediate; avoid scanning every
        // cgroup twice during startup before workloads have even settled.
        interval.reset();

        loop {
            tokio::select! {
                _ = interval.tick() => {},
                _ = shutdown_rx.recv() => {
                    info!("Health monitoring shutting down");
                    break;
                }
            }

            // Collect health metrics
            if let Err(err) = self.ws_handler.send_health_report().await {
                warn!("Failed to send health report: {}", err);
            }

            // Collect per-server resource stats
            if let Err(err) = self.ws_handler.send_resource_stats(None).await {
                warn!("Failed to send resource stats: {}", err);
            }
        }
    }

    fn clone_refs(&self) -> Self {
        Self {
            config: self.config.clone(),
            runtime: self.runtime.clone(),
            ws_handler: self.ws_handler.clone(),
            file_manager: self.file_manager.clone(),
            file_tunnel: self.file_tunnel.clone(),
            storage_manager: self.storage_manager.clone(),
            backend_connected: self.backend_connected.clone(),
            metrics: self.metrics.clone(),
        }
    }
}
