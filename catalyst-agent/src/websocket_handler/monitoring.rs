//! Health reporting, resource stats, reconciliation, and event monitoring.

use super::*;
use crate::runtime_manager::ContainerInfo;

struct HostStats {
    cpu_percent: f32,
    memory_usage_mb: u64,
    memory_total_mb: u64,
    disk_usage_mb: u64,
    disk_total_mb: u64,
    network_rx_bytes: u64,
    network_tx_bytes: u64,
    /// Effective CPU set containers may use on this node, canonical form
    /// (`"0-15"`). None when no source is readable.
    cpu_set: Option<String>,
}

/// Reuse CPU baselines and interface storage. All proc/sysfs reads and statvfs
/// run on the blocking pool, not a Tokio worker serving game-control traffic.
///
/// sysinfo 0.40 made `System::new`/`Networks::new` fallible, and the release
/// profile is `panic = "abort"`, so the sampler is built lazily into an `Option`
/// and a construction failure is returned as an error instead of unwrapped.
async fn collect_host_stats(data_dir: PathBuf) -> AgentResult<HostStats> {
    static SAMPLER: std::sync::LazyLock<std::sync::Mutex<Option<(System, Networks)>>> =
        std::sync::LazyLock::new(|| std::sync::Mutex::new(None));
    let run = tokio::task::spawn_blocking(move || -> AgentResult<HostStats> {
        let mut sampler = SAMPLER.lock().unwrap_or_else(|p| p.into_inner());
        let (system, networks) = match sampler.as_mut() {
            Some(sampler) => sampler,
            None => {
                let mut system = System::new().map_err(|e| {
                    AgentError::InternalError(format!("sysinfo init failed: {}", e))
                })?;
                system.refresh_cpu_usage();
                // Only the initial sample needs a second baseline. Later reports
                // measure CPU over the reporting interval rather than 200 ms.
                std::thread::sleep(sysinfo::MINIMUM_CPU_UPDATE_INTERVAL);
                let networks = Networks::new().map_err(|e| {
                    AgentError::InternalError(format!("sysinfo network init failed: {}", e))
                })?;
                sampler.insert((system, networks))
            }
        };
        system.refresh_cpu_usage();
        system.refresh_memory();
        networks.refresh(true);
        let mut network_rx_bytes = 0u64;
        let mut network_tx_bytes = 0u64;
        for (name, data) in networks.iter() {
            // sysinfo 0.40 hands interfaces over as OsString; on Linux the
            // kernel name is always valid UTF-8, so the lossy form is exact.
            if is_physical_interface(&name.to_string_lossy()) {
                network_rx_bytes = network_rx_bytes.saturating_add(data.total_received());
                network_tx_bytes = network_tx_bytes.saturating_add(data.total_transmitted());
            }
        }
        let (disk_usage_mb, disk_total_mb) = data_dir_disk_usage_mb(&data_dir);
        Ok(HostStats {
            cpu_percent: sanitize_cpu_percent(system.global_cpu_usage()),
            memory_usage_mb: system.used_memory() / (1024 * 1024),
            memory_total_mb: system.total_memory() / (1024 * 1024),
            disk_usage_mb,
            disk_total_mb,
            network_rx_bytes,
            network_tx_bytes,
            // Read alongside the other host metrics, on the blocking pool: the
            // panel needs the set to validate a CPU pin before it stores one.
            cpu_set: crate::runtime_manager::helpers::effective_cpu_set(),
        })
    })
    .await;
    match run {
        Ok(result) => result,
        Err(e) => Err(AgentError::InternalError(format!(
            "Host metrics task failed: {}",
            e
        ))),
    }
}
/// Convert ContainerStats cpu_throttling into wire fields: cumulative
/// throttled time and the throttled-periods ratio.
fn throttling_fields(t: &Option<(u64, u64, u64)>) -> (Option<u64>, Option<f64>) {
    match t {
        Some((periods, throttled, usec)) => {
            let ratio = if *periods > 0 {
                *throttled as f64 / *periods as f64
            } else {
                0.0
            };
            (Some(*usec), Some(ratio.clamp(0.0, 1.0)))
        }
        None => (None, None),
    }
}

/// Resolve the host-side data dir for a container. Data dirs are keyed by
/// server.uuid while containers are named by server.id; the stored start
/// message (keyed by container id) carries the uuid. That map is process-local
/// and rebuilt empty on every agent restart, so a server that was already
/// running has no entry; fall back to the /data bind source recorded in the
/// container's OCI spec, then to the container id itself (older installs where
/// the two coincide). None when no candidate exists under the data root.
async fn resolve_server_data_dir(
    runtime: &ContainerdRuntime,
    start_msgs: &RwLock<HashMap<String, Value>>,
    root: &std::path::Path,
    container_id: &str,
) -> Option<std::path::PathBuf> {
    let uuid = start_msgs
        .read()
        .await
        .get(container_id)
        .and_then(|msg| msg["serverUuid"].as_str())
        .map(|s| s.to_string());
    if let Some(u) = uuid {
        let p = root.join(&u);
        if p.exists() {
            return Some(p);
        }
    }
    // Without this the running server reported 0 disk usage after an agent
    // restart until it was restarted (which repopulated the map above).
    if let Ok(Some(source)) = runtime.container_data_dir(container_id).await {
        let p = std::path::PathBuf::from(source);
        if p.exists() {
            return Some(p);
        }
    }
    let p = root.join(container_id);
    if p.exists() { Some(p) } else { None }
}

/// The state to report for one reconciled container, or `None` to keep the
/// panel's last confirmed state and retry (#440).
///
/// Only affirmative evidence may change a reported state: `Unknown` (a failed
/// task lookup) proves nothing, a confirmed stop with a nonzero exit status is
/// a crash, and any other confirmed stop is a clean stop.
pub(crate) fn reconcile_state(
    liveness: ContainerLiveness,
    exit_code: Option<i32>,
) -> Option<(&'static str, Option<i32>)> {
    match liveness {
        ContainerLiveness::Unknown => None,
        ContainerLiveness::Running => Some(("running", None)),
        ContainerLiveness::Stopped => match exit_code {
            Some(code) if code != 0 => Some(("crashed", Some(code))),
            other => Some(("stopped", other)),
        },
    }
}

/// Split managed containers into the three lists reported by
/// `server_state_sync_complete`.
///
/// `found` keeps every managed container (the historical `foundContainers`
/// field). `running` and `stopped` carry only affirmative liveness answers so
/// the panel can tell a container left in Exited state by a host power outage
/// from a live one. `Unknown` (failed task lookup) stays in `found` only and
/// must never be treated as stopped.
pub(crate) fn classify_reconcile_containers(
    containers: &[ContainerInfo],
) -> (Vec<String>, Vec<String>, Vec<String>) {
    let mut found = Vec::new();
    let mut running = Vec::new();
    let mut stopped = Vec::new();
    for container in containers {
        if !container.managed {
            continue;
        }
        let name = normalize_container_name(&container.names);
        if name.is_empty() {
            continue;
        }
        found.push(name.clone());
        match container.liveness {
            ContainerLiveness::Running => running.push(name),
            ContainerLiveness::Stopped => stopped.push(name),
            ContainerLiveness::Unknown => {}
        }
    }
    (found, running, stopped)
}

/// Wire label for the scope of a server's network counters (#444).
///
/// `None` (the key is omitted) means the counters are this server's own.
/// `"node"` means the server shares the host network namespace, so no
/// per-server throughput exists and the node totals are not this server's.
/// `"unknown"` means the namespace could not be determined.
pub(crate) fn network_scope_label(
    scope: crate::runtime_manager::NetNamespaceScope,
) -> Option<&'static str> {
    use crate::runtime_manager::NetNamespaceScope;
    match scope {
        NetNamespaceScope::Isolated => None,
        NetNamespaceScope::Host => Some("node"),
        NetNamespaceScope::Unknown => Some("unknown"),
    }
}

impl WebSocketHandler {
    pub async fn send_health_report(&self) -> AgentResult<()> {
        debug!("Sending health report");
        let containers = self.runtime.list_containers().await?;
        let stats = collect_host_stats(self.config.server.data_dir.clone()).await?;

        let health = HealthReport {
            ty: "health_report",
            nodeId: &self.config.server.node_id,
            timestamp: crate::clock::now_millis(),
            agentVersion: env!("CARGO_PKG_VERSION"),
            cpuPercent: stats.cpu_percent,
            memoryUsageMb: stats.memory_usage_mb,
            memoryTotalMb: stats.memory_total_mb,
            diskUsageMb: stats.disk_usage_mb,
            diskTotalMb: stats.disk_total_mb,
            containerCount: containers.iter().filter(|c| c.managed).count(),
            uptimeSeconds: get_uptime().await,
            networkRxBytes: stats.network_rx_bytes,
            networkTxBytes: stats.network_tx_bytes,
            hostCpuSet: stats.cpu_set.as_deref(),
        };
        let health_text = serde_json::to_string(&health).unwrap_or_default();

        debug!("Health report: {}", health_text);

        let writer = self.verified_writer().await;
        if let Some(ws) = writer {
            send_ws_with_timeout(&ws, Message::Text(health_text.into()))
                .await
                .map_err(|e| AgentError::NetworkError(e.to_string()))?;
        }

        Ok(())
    }

    pub async fn reconcile_server_states(&self) -> AgentResult<()> {
        debug!("Starting server state reconciliation");

        let containers = self.runtime.list_containers().await?;
        let writer = self.verified_writer().await;
        let Some(ws) = writer else {
            debug!("No verified WebSocket connection, skipping reconciliation");
            return Ok(());
        };

        let container_count = containers.iter().filter(|c| c.managed).count();

        // found_uuids keeps every managed container for compatibility; the
        // running/stopped lists carry affirmative liveness so the panel can
        // restore previously-running servers whose container still exists in
        // Exited state after a power outage.
        let (found_uuids, running_uuids, stopped_uuids) =
            classify_reconcile_containers(&containers);

        // Report state for all known containers
        for container in &containers {
            if !container.managed {
                continue;
            }
            let server_uuid = normalize_container_name(&container.names);
            if server_uuid.is_empty() {
                continue;
            }

            // #440: a failed task lookup is not an exit. Keep the last
            // confirmed state, mark the freshness gap in the log, and retry on
            // the next tick instead of telling the panel the server stopped.
            let Some((state, exit_code)) = reconcile_state(container.liveness, container.exit_code)
            else {
                debug!(
                    "Skipping reconciliation for {} ({}): task status unknown, keeping the last confirmed state and retrying",
                    container.names, server_uuid
                );
                continue;
            };

            debug!(
                "Reconciling container: name='{}', uuid='{}', status='{}', state='{}'",
                container.names, server_uuid, container.status, state
            );

            let msg = ServerStateSync {
                ty: "server_state_sync",
                serverUuid: &server_uuid,
                containerId: &server_uuid,
                state,
                exitCode: exit_code,
                timestamp: crate::clock::now_millis(),
            };
            let text = serde_json::to_string(&msg).unwrap_or_default();

            if let Err(err) = send_ws_with_timeout(&ws, Message::Text(text.into())).await {
                warn!("Failed to send state sync: {}", err);
                break;
            }
        }

        // Send reconciliation complete message so backend knows which servers are missing
        #[derive(serde::Serialize)]
        #[allow(non_snake_case)]
        struct ServerStateSyncComplete<'a> {
            #[serde(rename = "type")]
            ty: &'static str,
            nodeId: &'a str,
            foundContainers: &'a [String],
            runningContainers: &'a [String],
            stoppedContainers: &'a [String],
            timestamp: i64,
        }
        let complete_msg = ServerStateSyncComplete {
            ty: "server_state_sync_complete",
            nodeId: &self.config.server.node_id,
            foundContainers: &found_uuids,
            runningContainers: &running_uuids,
            stoppedContainers: &stopped_uuids,
            timestamp: crate::clock::now_millis(),
        };
        let complete_text = serde_json::to_string(&complete_msg).unwrap_or_default();

        if let Err(err) = send_ws_with_timeout(&ws, Message::Text(complete_text.into())).await {
            warn!("Failed to send reconciliation complete: {}", err);
        }

        // Send discovered containers info for auto-import feature
        let mut discovered = Vec::new();
        for c in containers.iter().filter(|c| c.managed) {
            let inspect = self.runtime.inspect_container(&c.id).await.ok().flatten();
            discovered.push(DiscoveredServer {
                containerId: &c.id,
                image: &c.image,
                status: &c.status,
                labels: &c.labels,
                networkMode: inspect.as_ref().map(|i| i.network_mode.clone()),
                memoryLimitMb: inspect.as_ref().and_then(|i| {
                    if i.memory_limit_bytes > 0 {
                        Some((i.memory_limit_bytes as u64) / (1024 * 1024))
                    } else {
                        None
                    }
                }),
                cpuCpus: inspect.as_ref().and_then(|i| i.cpu_cpus.clone()),
                cpuCores: inspect.as_ref().and_then(|i| {
                    if i.cpu_quota > 0 && i.cpu_period > 0 {
                        Some((i.cpu_quota as u64) / (i.cpu_period as u64))
                    } else {
                        None
                    }
                }),
                startupCommand: inspect
                    .as_ref()
                    .map(|i| i.startup_command.clone())
                    .filter(|s| !s.is_empty()),
                envVarNames: inspect
                    .as_ref()
                    .map(|i| i.env_var_names.clone())
                    .unwrap_or_default(),
            });
        }

        if !discovered.is_empty() {
            let discovered_msg = DiscoveredServers {
                ty: "discovered_servers",
                nodeId: &self.config.server.node_id,
                containers: discovered,
                timestamp: crate::clock::now_millis(),
            };
            let discovered_text = serde_json::to_string(&discovered_msg).unwrap_or_default();

            if let Err(err) = send_ws_with_timeout(&ws, Message::Text(discovered_text.into())).await
            {
                warn!("Failed to send discovered servers: {}", err);
            }
        }

        info!(
            "Server state reconciliation complete: {} containers checked",
            container_count
        );
        Ok(())
    }

    pub(crate) async fn monitor_global_events(&self) -> AgentResult<()> {
        info!("Starting global container event monitor for instant state syncing");

        let mut retry_delay = Duration::from_secs(5);
        let mut attempt = 0u32;
        let mut consecutive_failures = 0u32;
        let mut diagnosed = false;
        let mut events_service_broken = false;
        let mut ctr_fallback_active = false;
        let mut ctr_fallback_failures = 0u32;
        loop {
            attempt += 1;
            debug!(
                "monitor_global_events: attempt {} starting (retry_delay={:?})",
                attempt, retry_delay
            );

            if events_service_broken {
                warn!(
                    "Event monitor DISABLED: all event sources exhausted. \
                     Falling back to periodic reconciliation (30-sec interval)."
                );
                self.report_error(
                    ErrorLevel::Critical,
                    "agent:event_monitor_disabled",
                    "Event monitor disabled — all event sources exhausted. \
                     Check that ctr is installed and containerd is healthy.",
                    None,
                    None,
                )
                .await;
                return Ok(());
            }

            // ── ctr subprocess monitor ──
            // Once activated, skip gRPC entirely; stay in the ctr path.
            if ctr_fallback_active {
                debug!("monitor_global_events: using ctr events subprocess");
                match self.runtime.start_ctr_events().await {
                    Ok((mut ctr_guard, ctr_lines)) => {
                        ctr_fallback_failures = 0;
                        // Store PID for explicit cleanup on agent shutdown.
                        *self.ctr_event_pid.lock().await = ctr_guard.pid();
                        info!("ctr events subprocess started — real-time event monitoring");
                        let mut lines = ctr_lines;
                        loop {
                            match lines.next_line().await {
                                Ok(Some(line)) => {
                                    if let Some(ce) = parse_ctr_event_line(&line) {
                                        if !ce.container_id.starts_with("cm")
                                            && !ce.container_id.starts_with("catalyst-")
                                        {
                                            continue;
                                        }
                                        match ce.topic.as_str() {
                                            "/tasks/start" | "/tasks/exit" | "/tasks/paused" => {
                                                tokio::time::sleep(Duration::from_millis(100))
                                                    .await;
                                                if let Err(e) = self
                                                    .sync_container_state(&ce.container_id)
                                                    .await
                                                {
                                                    warn!(
                                                        "ctr events: sync for {} failed: {}",
                                                        ce.container_id, e
                                                    );
                                                }
                                            }
                                            "/containers/delete" => {
                                                if let Err(e) = self
                                                    .sync_removed_container_state(&ce.container_id)
                                                    .await
                                                {
                                                    warn!(
                                                        "ctr events: sync-removed for {} failed: {}",
                                                        ce.container_id, e
                                                    );
                                                }
                                            }
                                            _ => {}
                                        }
                                    }
                                }
                                Ok(None) => break,
                                Err(e) => {
                                    warn!("ctr events: line read error: {}", e);
                                    break;
                                }
                            }
                        }
                        // ctr exited — kill and reap the child explicitly (the
                        // guard's Drop only signals, which left a zombie per
                        // restart), then restart after a short delay.
                        ctr_guard.kill_and_wait().await;
                        *self.ctr_event_pid.lock().await = None;
                        warn!("ctr events subprocess exited, restarting in 5s...");
                        tokio::time::sleep(Duration::from_secs(5)).await;
                        continue;
                    }
                    Err(ctr_err) => {
                        ctr_fallback_failures += 1;
                        error!(
                            "ctr events: spawn failed (failure {}/{}): {}. \
                             Retrying in {:?}...",
                            ctr_fallback_failures,
                            MAX_EVENT_SUBSCRIBE_FAILURES,
                            ctr_err,
                            retry_delay
                        );
                        if ctr_fallback_failures >= MAX_EVENT_SUBSCRIBE_FAILURES {
                            events_service_broken = true;
                            continue;
                        }
                        tokio::time::sleep(retry_delay).await;
                        retry_delay = (retry_delay * 2).min(Duration::from_secs(60));
                        continue;
                    }
                }
            }

            if consecutive_failures >= MAX_EVENT_SUBSCRIBE_FAILURES {
                warn!(
                    "gRPC Subscribe failed {} consecutive times — switching to ctr events fallback.",
                    consecutive_failures
                );
                self.report_error(
                    ErrorLevel::Warn,
                    "agent:event_monitor",
                    &format!(
                        "containerd gRPC event subscription failed {} consecutive times — degraded to ctr events subprocess fallback. State syncing continues, but check containerd health on this node.",
                        consecutive_failures
                    ),
                    None,
                    None,
                )
                .await;
                ctr_fallback_active = true;
                consecutive_failures = 0;
                continue;
            }

            // Pre-subscription health check: verify containerd is responsive
            // before attempting a long-lived event stream subscription.
            debug!("monitor_global_events: health check - calling list_containers()");
            match tokio::time::timeout(Duration::from_secs(5), self.runtime.list_containers()).await
            {
                Ok(Ok(containers)) => {
                    debug!(
                        "monitor_global_events: health check OK ({} containers)",
                        containers.len()
                    );
                }
                Ok(Err(e)) => {
                    error!(
                        "monitor_global_events: health check failed: {}. Retrying in {:?}...",
                        e, retry_delay
                    );
                    tokio::time::sleep(retry_delay).await;
                    retry_delay = (retry_delay * 2).min(Duration::from_secs(60));
                    continue;
                }
                Err(_) => {
                    error!(
                        "monitor_global_events: health check timed out after 5s. Retrying in {:?}...",
                        retry_delay
                    );
                    tokio::time::sleep(retry_delay).await;
                    retry_delay = (retry_delay * 2).min(Duration::from_secs(60));
                    continue;
                }
            }

            // Subscribe to all events
            debug!(
                "monitor_global_events: attempt {} - calling subscribe_to_all_events()",
                attempt
            );
            let event_stream = match self.runtime.subscribe_to_all_events().await {
                Ok(stream) => {
                    info!(
                        "monitor_global_events: subscription established on attempt {}",
                        attempt
                    );
                    stream
                }
                Err(e) => {
                    consecutive_failures += 1;
                    error!(
                        "monitor_global_events: subscribe failed on attempt {} (failure {}/{}): {}. Retrying in {:?}...",
                        attempt, consecutive_failures, MAX_EVENT_SUBSCRIBE_FAILURES, e, retry_delay
                    );
                    // Run diagnostic once on first failure to capture containerd version & events status
                    if !diagnosed {
                        diagnosed = true;
                        let diag_result = self.runtime.diagnose_events_service().await;
                        let report = match &diag_result {
                            Ok(r) => {
                                warn!("Event monitor diagnostic: {}", r);
                                r.clone()
                            }
                            Err(e) => {
                                warn!("Event monitor diagnostic failed: {}", e);
                                e.to_string()
                            }
                        };
                        if report.contains("UNRESPONSIVE") {
                            info!(
                                "gRPC events unresponsive — switching to ctr events subprocess fallback"
                            );
                            ctr_fallback_active = true;
                            consecutive_failures = 0; // reset so we don't trip the >= MAX guard
                            continue; // short-circuit: next iteration jumps into ctr path
                        }
                    }
                    tokio::time::sleep(retry_delay).await;
                    retry_delay = (retry_delay * 2).min(Duration::from_secs(60));
                    continue;
                }
            };

            // Reset backoff and failure counter after successful subscription
            attempt = 0;
            consecutive_failures = 0;
            retry_delay = Duration::from_secs(5);

            let mut receiver = event_stream.receiver;

            // Read events from containerd gRPC streaming
            while let Ok(Some(envelope)) = receiver.message().await {
                let topic = &envelope.topic;

                if topic.is_empty() {
                    continue;
                }

                // Extract container ID from the event envelope
                // containerd events include the container ID in the event payload
                let container_name = if let Some(ref event) = envelope.event {
                    // Try to parse the container_id from the protobuf Any
                    extract_container_id_from_event(event).unwrap_or_default()
                } else {
                    String::new()
                };

                if container_name.is_empty() {
                    continue;
                }

                // Skip non-Catalyst containers (Catalyst uses CUID IDs starting with 'c' or 'catalyst-installer-')
                if !container_name.starts_with("cm") && !container_name.starts_with("catalyst-") {
                    continue;
                }

                // Map containerd event topics to state-changing events
                match topic.as_str() {
                    "/tasks/start" | "/tasks/exit" | "/tasks/paused" => {
                        debug!("Container {} event: {}", container_name, topic);

                        // Give the container a moment to stabilize state
                        tokio::time::sleep(Duration::from_millis(100)).await;

                        // Sync this specific container's state
                        if let Err(e) = self.sync_container_state(&container_name).await {
                            warn!("Failed to sync state for {}: {}", container_name, e);
                        }
                    }
                    "/containers/delete" => {
                        // Container has been removed - report as stopped immediately
                        debug!("Container {} removed", container_name);
                        if let Err(e) = self.sync_removed_container_state(&container_name).await {
                            warn!("Failed to sync removed state for {}: {}", container_name, e);
                        }
                    }
                    _ => {
                        // Ignore other events
                    }
                }
            }

            // Stream ended, restart
            warn!("Global event stream ended, restarting in 5s...");
            drop(receiver);
            tokio::time::sleep(Duration::from_secs(5)).await;
        }
    }

    async fn sync_container_state(&self, container_name: &str) -> AgentResult<()> {
        let writer = self.verified_writer().await;
        let Some(ws) = writer else {
            return Ok(()); // No verified connection, skip
        };

        // Check if container exists first
        if !self.runtime.container_exists(container_name).await {
            // Container doesn't exist - treat as stopped/removed
            return self.sync_removed_container_state(container_name).await;
        }

        // Check if container is running and get its state
        let is_running = self
            .runtime
            .is_container_running(container_name)
            .await
            .unwrap_or(false);

        let exit_code = if !is_running {
            self.runtime
                .get_container_exit_code(container_name)
                .await
                .ok()
                .flatten()
        } else {
            None
        };

        // A non-zero exit code means the container crashed, not a clean stop
        let state = if is_running {
            "running"
        } else if exit_code.is_some_and(|code| code != 0) {
            "crashed"
        } else {
            "stopped"
        };

        let msg = ServerStateSync {
            ty: "server_state_sync",
            serverUuid: container_name,
            containerId: container_name,
            state,
            exitCode: exit_code,
            timestamp: crate::clock::now_millis(),
        };
        let text = serde_json::to_string(&msg).unwrap_or_default();

        send_ws_with_timeout(&ws, Message::Text(text.into()))
            .await
            .map_err(|e| AgentError::NetworkError(e.to_string()))?;

        debug!("Synced state for {}: {}", container_name, state);
        Ok(())
    }

    async fn sync_removed_container_state(&self, container_name: &str) -> AgentResult<()> {
        let writer = self.verified_writer().await;
        let Some(ws) = writer else {
            return Ok(()); // No verified connection, skip
        };

        let msg = ServerStateSync {
            ty: "server_state_sync",
            serverUuid: container_name,
            containerId: container_name,
            state: "stopped",
            exitCode: None,
            timestamp: crate::clock::now_millis(),
        };
        let text = serde_json::to_string(&msg).unwrap_or_default();

        send_ws_with_timeout(&ws, Message::Text(text.into()))
            .await
            .map_err(|e| AgentError::NetworkError(e.to_string()))?;

        debug!("Synced removed container {} as stopped", container_name);
        Ok(())
    }

    pub async fn send_resource_stats(&self, target_server: Option<&str>) -> AgentResult<()> {
        let writer_opt = self.verified_writer().await;

        // Fast path for targeted immediate requests — avoid listing all containers
        if let Some(target) = target_server {
            let is_running = match tokio::time::timeout(
                Duration::from_secs(2),
                self.runtime.is_container_running(target),
            )
            .await
            {
                Ok(Ok(r)) => r,
                Ok(Err(e)) => {
                    warn!(
                        "Fast-path is_container_running failed for {}: {}",
                        target, e
                    );
                    false
                }
                Err(_) => {
                    warn!("Fast-path is_container_running timed out for {}", target);
                    false
                }
            };

            if is_running {
                let stats = match tokio::time::timeout(
                    Duration::from_secs(3),
                    self.runtime.get_stats(target),
                )
                .await
                {
                    Ok(Ok(s)) => s,
                    Ok(Err(err)) => {
                        warn!("Fast-path get_stats failed for {}: {}", target, err);
                        return Ok(());
                    }
                    Err(_) => {
                        warn!("Fast-path get_stats timed out for {}", target);
                        return Ok(());
                    }
                };

                let cpu_percent = parse_percent(&stats.cpu_percent).unwrap_or(0.0);
                let memory_usage_mb = parse_memory_usage_mb(&stats.memory_usage).unwrap_or(0);
                let network_rx_bytes = stats.network_rx_bytes;
                let network_tx_bytes = stats.network_tx_bytes;
                let disk_io_mb = (stats.block_read_bytes + stats.block_write_bytes) / (1024 * 1024);
                let disk_read_mb = stats.block_read_bytes / (1024 * 1024);
                let disk_write_mb = stats.block_write_bytes / (1024 * 1024);

                // Disk usage from the host side: the container's /data is a
                // bind of <data_dir>/<uuid>, so one statvfs replaces a fork+
                // exec of `df` inside the container (3 gRPC round trips plus a
                // shim fork per sample — O(N) process churn every 5 s).
                // On failure report zeros: block-IO counters measure
                // throughput, not capacity, and must never stand in for usage.
                let (disk_usage_mb, disk_total_mb) = match resolve_server_data_dir(
                    &self.runtime,
                    &self.start_server_messages,
                    &self.config.server.data_dir,
                    target,
                )
                .await
                {
                    Some(p) => data_dir_disk_usage_mb(&p),
                    None => (0, 0),
                };
                let (cpu_throttled_usec, cpu_throttled_ratio) =
                    throttling_fields(&stats.cpu_throttling);

                let payload = ResourceStats {
                    ty: "resource_stats",
                    serverUuid: target,
                    cpuPercent: cpu_percent,
                    memoryUsageMb: memory_usage_mb,
                    networkRxBytes: network_rx_bytes,
                    networkTxBytes: network_tx_bytes,
                    networkScope: network_scope_label(stats.network_scope),
                    diskIoMb: disk_io_mb,
                    diskReadMb: Some(disk_read_mb),
                    diskWriteMb: Some(disk_write_mb),
                    diskUsageMb: disk_usage_mb,
                    diskTotalMb: disk_total_mb,
                    cpuThrottledUsec: cpu_throttled_usec,
                    cpuThrottledRatio: cpu_throttled_ratio,
                    timestamp: crate::clock::now_millis(),
                };
                let payload_text = serde_json::to_string(&payload).unwrap_or_default();

                match &writer_opt {
                    Some(ws) => {
                        match send_ws_with_timeout(ws, Message::Text(payload_text.clone().into()))
                            .await
                        {
                            Ok(_) => {}
                            Err(err) => {
                                warn!("Failed to send resource stats: {}. Buffering to disk.", err);
                                if let Err(e) = self
                                    .storage_manager
                                    .append_buffered_metric(&payload_text)
                                    .await
                                {
                                    warn!("Failed to buffer metric to disk: {}", e);
                                }
                            }
                        }
                    }
                    None => {
                        if let Err(e) = self
                            .storage_manager
                            .append_buffered_metric(&payload_text)
                            .await
                        {
                            warn!("Failed to buffer metric to disk: {}", e);
                        }
                    }
                }
                return Ok(());
            }

            // Not running — nothing to report
            return Ok(());
        }

        // Slow path — periodic health check: list all containers
        let containers =
            match tokio::time::timeout(Duration::from_secs(10), self.runtime.list_containers())
                .await
            {
                Ok(Ok(c)) => c,
                Ok(Err(e)) => {
                    warn!("Failed to list containers for resource stats: {}", e);
                    return Err(e);
                }
                Err(_) => {
                    warn!("list_containers timed out after 10s");
                    return Err(AgentError::NetworkError(
                        "list_containers timed out".to_string(),
                    ));
                }
            };

        if containers.is_empty() {
            return Ok(());
        }

        let sem = Arc::new(Semaphore::new(10));
        // Keep the number of spawned futures bounded as well as the number of
        // concurrent runtime calls. A large node can otherwise accumulate one
        // waiting Tokio task per container on every polling tick.
        const TASK_BATCH_SIZE: usize = 10;
        let mut handles = Vec::with_capacity(TASK_BATCH_SIZE);
        let mut metrics: Vec<ResourceStatsEntry> = Vec::new();

        for container in containers {
            if !container.status.contains("Up") || !container.managed {
                continue;
            }

            let server_uuid = normalize_container_name(&container.names);
            if server_uuid.is_empty() {
                continue;
            }

            let runtime = self.runtime.clone();
            let data_root = self.config.server.data_dir.clone();
            let start_msgs = self.start_server_messages.clone();
            let sem = sem.clone();
            let handle = tokio::spawn(async move {
                let _permit = match sem.acquire().await {
                    Ok(p) => p,
                    Err(_) => return None,
                };
                let stats = match tokio::time::timeout(
                    Duration::from_secs(5),
                    runtime.get_stats(&container.id),
                )
                .await
                {
                    Ok(Ok(s)) => s,
                    Ok(Err(err)) => {
                        warn!(
                            "Failed to fetch stats for container {}: {}",
                            container.id, err
                        );
                        return None;
                    }
                    Err(_) => {
                        warn!("get_stats timed out for container {}", container.id);
                        return None;
                    }
                };

                let cpu_percent = parse_percent(&stats.cpu_percent).unwrap_or(0.0);
                let memory_usage_mb = parse_memory_usage_mb(&stats.memory_usage).unwrap_or(0);
                let network_rx_bytes = stats.network_rx_bytes;
                let network_tx_bytes = stats.network_tx_bytes;
                let disk_io_mb = (stats.block_read_bytes + stats.block_write_bytes) / (1024 * 1024);
                let disk_read_mb = stats.block_read_bytes / (1024 * 1024);
                let disk_write_mb = stats.block_write_bytes / (1024 * 1024);

                // Disk usage via host-side statvfs on the bind source (see the
                // fast-path comment): replaces an in-container `df` exec per
                // container per tick. Data dirs are keyed by server.uuid; the
                // container id here is server.id, so resolve via the stored
                // start message. Unresolvable → (0, 0); block-IO counters are
                // NOT substituted — they measure throughput, not capacity.
                let server_path =
                    resolve_server_data_dir(&runtime, &start_msgs, &data_root, &container.id).await;
                let (disk_usage_mb, disk_total_mb) = match server_path {
                    Some(p) => data_dir_disk_usage_mb(&p),
                    None => (0, 0),
                };

                let (cpu_throttled_usec, cpu_throttled_ratio) =
                    throttling_fields(&stats.cpu_throttling);
                Some(ResourceStatsEntry {
                    serverUuid: server_uuid,
                    cpuPercent: cpu_percent,
                    memoryUsageMb: memory_usage_mb,
                    networkRxBytes: network_rx_bytes,
                    networkTxBytes: network_tx_bytes,
                    networkScope: network_scope_label(stats.network_scope),
                    diskIoMb: disk_io_mb,
                    diskReadMb: Some(disk_read_mb),
                    diskWriteMb: Some(disk_write_mb),
                    diskUsageMb: disk_usage_mb,
                    diskTotalMb: disk_total_mb,
                    cpuThrottledUsec: cpu_throttled_usec,
                    cpuThrottledRatio: cpu_throttled_ratio,
                    timestamp: crate::clock::now_millis(),
                })
            });
            handles.push(handle);

            if handles.len() == TASK_BATCH_SIZE {
                for handle in handles.drain(..) {
                    if let Ok(Some(entry)) = handle.await {
                        metrics.push(entry);
                    }
                }
            }
        }

        for handle in handles {
            if let Ok(Some(entry)) = handle.await {
                metrics.push(entry);
            }
        }

        if metrics.is_empty() {
            return Ok(());
        }

        let batch = ResourceStatsBatch {
            ty: "resource_stats_batch",
            metrics,
            timestamp: crate::clock::now_millis(),
        };
        let payload_text = serde_json::to_string(&batch).unwrap_or_default();

        match &writer_opt {
            Some(ws) => {
                match send_ws_with_timeout(ws, Message::Text(payload_text.clone().into())).await {
                    Ok(_) => {}
                    Err(err) => {
                        warn!(
                            "Failed to send resource stats batch: {}. Buffering to disk.",
                            err
                        );
                        if let Err(e) = self
                            .storage_manager
                            .append_buffered_metric(&payload_text)
                            .await
                        {
                            warn!("Failed to buffer metric to disk: {}", e);
                        }
                    }
                }
            }
            None => {
                // No connection - persist metric locally for later flush
                if let Err(e) = self
                    .storage_manager
                    .append_buffered_metric(&payload_text)
                    .await
                {
                    warn!("Failed to buffer metric to disk: {}", e);
                }
            }
        }

        Ok(())
    }
}

#[cfg(test)]
mod reconcile_state_tests {
    use super::reconcile_state;
    use crate::runtime_manager::ContainerLiveness;

    #[test]
    fn failed_lookup_keeps_the_last_confirmed_state() {
        // #440: a containerd status timeout must not be reported as stopped.
        assert_eq!(reconcile_state(ContainerLiveness::Unknown, None), None);
        // …even if a stale exit code is handed in.
        assert_eq!(reconcile_state(ContainerLiveness::Unknown, Some(1)), None);
    }

    #[test]
    fn running_control_reports_running() {
        assert_eq!(
            reconcile_state(ContainerLiveness::Running, None),
            Some(("running", None))
        );
    }

    #[test]
    fn confirmed_exit_still_reports_crashing_and_stopping() {
        assert_eq!(
            reconcile_state(ContainerLiveness::Stopped, Some(1)),
            Some(("crashed", Some(1)))
        );
        assert_eq!(
            reconcile_state(ContainerLiveness::Stopped, Some(0)),
            Some(("stopped", Some(0)))
        );
        assert_eq!(
            reconcile_state(ContainerLiveness::Stopped, None),
            Some(("stopped", None))
        );
    }

    #[test]
    fn network_counters_are_labelled_when_not_per_server() {
        use super::network_scope_label;
        use crate::runtime_manager::NetNamespaceScope;
        // Own namespace: the counters are this server's, no label needed.
        assert_eq!(network_scope_label(NetNamespaceScope::Isolated), None);
        // Host network: only node totals exist, so say so.
        assert_eq!(network_scope_label(NetNamespaceScope::Host), Some("node"));
        assert_eq!(
            network_scope_label(NetNamespaceScope::Unknown),
            Some("unknown")
        );
    }

    #[test]
    fn only_affirmative_answers_decide_liveness() {
        assert_eq!(ContainerLiveness::Running.is_running(), Some(true));
        assert_eq!(ContainerLiveness::Stopped.is_running(), Some(false));
        assert_eq!(ContainerLiveness::Unknown.is_running(), None);
    }

    #[test]
    fn reconcile_complete_lists_separate_liveness_buckets() {
        use super::classify_reconcile_containers;
        use crate::runtime_manager::ContainerInfo;
        use std::collections::HashMap;

        let info = |name: &str, liveness: ContainerLiveness, managed: bool| ContainerInfo {
            id: name.trim_start_matches('/').to_string(),
            names: name.to_string(),
            managed,
            status: String::new(),
            command: String::new(),
            image: String::new(),
            labels: HashMap::new(),
            liveness,
            exit_code: None,
        };
        let containers = vec![
            info("/server-a", ContainerLiveness::Running, true),
            info("/server-b", ContainerLiveness::Stopped, true),
            info("/server-c", ContainerLiveness::Unknown, true),
            info("/server-d", ContainerLiveness::Running, false),
            info("/", ContainerLiveness::Running, true),
        ];
        let (found, running, stopped) = classify_reconcile_containers(&containers);
        assert_eq!(found, vec!["server-a", "server-b", "server-c"]);
        assert_eq!(running, vec!["server-a"]);
        assert_eq!(stopped, vec!["server-b"]);
    }
}
