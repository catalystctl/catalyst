//! Console I/O, log streaming, container exit handling, and EULA management.

use super::*;

/// Read only the bytes appended to `path` since `pos` (seek-based tail).
/// Replaces the previous full-file `read_to_string` each poll, which cost
/// O(file size) — up to 10 MB re-read and re-validated every 50-200 ms per
/// running container.
///
/// Returns the new bytes as a String (possibly empty). The caller advances
/// `pos` by the processed length (excluding any trailing partial line), so
/// this helper leaves `pos` untouched except when it must resync: after a
/// truncate/rotate (pos > len, restart from 0) or when the appended chunk is
/// not valid UTF-8 (skip it rather than wedge the tail on the same bytes).
pub(crate) async fn read_new_tail_bytes(path: &Path, pos: &mut u64) -> std::io::Result<String> {
    let meta = tokio::fs::metadata(path).await?;
    let len = meta.len();
    if *pos > len {
        // File was truncated/rotated under us — start over.
        *pos = 0;
    }
    if *pos >= len {
        return Ok(String::new());
    }
    use tokio::io::{AsyncReadExt, AsyncSeekExt};
    let mut file = tokio::fs::File::open(path).await?;
    file.seek(std::io::SeekFrom::Start(*pos)).await?;
    // Read only the observed suffix, not bytes appended indefinitely while
    // draining. Do not cut arbitrary UTF-8 or terminal-line boundaries.
    let mut buf = Vec::with_capacity((len - *pos) as usize);
    file.take(len - *pos).read_to_end(&mut buf).await?;
    match String::from_utf8(buf) {
        Ok(text) => Ok(text),
        Err(error) if error.utf8_error().error_len().is_none() => {
            // A code point can span separate game writes (or this read's
            // snapshot boundary). Return the valid prefix and hold the partial
            // bytes below the caller's cursor until the next poll completes it.
            let valid_len = error.utf8_error().valid_up_to();
            let mut bytes = error.into_bytes();
            bytes.truncate(valid_len);
            String::from_utf8(bytes)
                .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e))
        }
        Err(_) => {
            // Skip the undecodable chunk (byte offsets stay consistent) and
            // resume from EOF instead of re-reading the same bytes forever.
            warn!(
                "console log {} had non-UTF-8 data; skipping chunk",
                path.display()
            );
            *pos = len;
            Ok(String::new())
        }
    }
}

/// Container exits are also delivered by the event monitor. Polling here is a
/// fallback, so keep a bounded detection delay instead of issuing one gRPC
/// task-status request per log-tail iteration per running server.
const CONSOLE_STATE_POLL_INTERVAL: Duration = Duration::from_secs(2);

/// Whether the caller may abort a registered monitor task (#441).
///
/// `caller` is the id of the task asking for the monitor to stop, `monitor`
/// the id of the registered monitor. A task must never cancel itself: the
/// exit monitor is the task that runs the automatic restart, and the restart's
/// own cleanup asks for the monitor to stop. Without this guard the cleanup
/// cancelled the restart it was part of.
pub(crate) fn may_abort_monitor(caller: Option<tokio::task::Id>, monitor: tokio::task::Id) -> bool {
    caller != Some(monitor)
}

/// Stop the monitor registered for `server_id`, unless the caller is that very
/// monitor task (#441).
///
/// The registration is kept when the caller is the monitor: the restart it is
/// running must survive its own cleanup, and a later stop from another task
/// (a panel command, a delete) can still cancel the restart. Returns `true`
/// when a registered monitor was aborted.
pub(crate) async fn stop_registered_monitor(
    tasks: &tokio::sync::RwLock<HashMap<String, tokio::task::JoinHandle<()>>>,
    caller: Option<tokio::task::Id>,
    server_id: &str,
) -> bool {
    let mut tasks = tasks.write().await;
    if let Some(handle) = tasks.get(server_id) {
        if !may_abort_monitor(caller, handle.id()) {
            // The exit monitor is running the automatic restart it just
            // triggered. Cancelling it here would stop it after it announced
            // "starting" and before the replacement container exists, leaving
            // the server down with no failure reported.
            info!(
                "Exit monitor for {} is running the restart; not aborting it",
                server_id
            );
            return false;
        }
    }
    match tasks.remove(server_id) {
        Some(handle) => {
            handle.abort();
            true
        }
        None => false,
    }
}

/// Drop the monitor registration when the monitor task finishes (#441).
///
/// The exit monitor is not aborted when it runs the automatic restart, so it
/// must clean up its own registration instead. A registration replaced by a
/// newer monitor (`spawn_exit_monitor`) is left alone.
pub(crate) async fn deregister_monitor(
    tasks: &tokio::sync::RwLock<HashMap<String, tokio::task::JoinHandle<()>>>,
    caller: Option<tokio::task::Id>,
    server_id: &str,
) {
    let mut tasks = tasks.write().await;
    if tasks
        .get(server_id)
        .is_some_and(|handle| Some(handle.id()) == caller)
    {
        tasks.remove(server_id);
    }
}

impl WebSocketHandler {
    pub(crate) async fn resume_console(&self, msg: &Value) -> AgentResult<()> {
        let server_id = msg["serverId"]
            .as_str()
            .ok_or_else(|| AgentError::InvalidRequest("Missing serverId".to_string()))?;
        let server_uuid = msg["serverUuid"]
            .as_str()
            .ok_or_else(|| AgentError::InvalidRequest("Missing serverUuid".to_string()))?;

        let container_id = self.resolve_container_id(server_id, server_uuid).await;
        if container_id.is_empty() {
            debug!(
                "Resume console skipped; container not found for {} ({})",
                server_id, server_uuid
            );
            return Ok(());
        }

        if !self
            .runtime
            .is_container_running(&container_id)
            .await
            .unwrap_or(false)
        {
            debug!(
                "Resume console skipped; container not running: {}",
                container_id
            );
            return Ok(());
        }

        self.spawn_log_stream(server_id, &container_id);

        Ok(())
    }

    async fn resolve_console_container_id(
        &self,
        server_id: &str,
        server_uuid: &str,
    ) -> Option<String> {
        let server_id_exists = self.runtime.container_exists(server_id).await;
        let server_uuid_exists = if server_uuid != server_id {
            self.runtime.container_exists(server_uuid).await
        } else {
            false
        };

        if !server_id_exists && !server_uuid_exists {
            return None;
        }

        let server_id_running = if server_id_exists {
            self.runtime
                .is_container_running(server_id)
                .await
                .unwrap_or(false)
        } else {
            false
        };
        let server_uuid_running = if server_uuid_exists {
            self.runtime
                .is_container_running(server_uuid)
                .await
                .unwrap_or(false)
        } else {
            false
        };

        if server_id_running && !server_uuid_running {
            debug!(
                "Console container resolved to serverId {} (uuid {})",
                server_id, server_uuid
            );
            return Some(server_id.to_string());
        }

        if server_uuid_running && !server_id_running {
            warn!(
                "Console container resolved to uuid {} because serverId {} is not running",
                server_uuid, server_id
            );
            return Some(server_uuid.to_string());
        }

        if server_id_running && server_uuid_running {
            warn!(
                "Both serverId {} and uuid {} containers are running; using serverId",
                server_id, server_uuid
            );
            return Some(server_id.to_string());
        }

        if server_id_exists {
            debug!(
                "Console container resolved to serverId {} (uuid {}), container is stopped",
                server_id, server_uuid
            );
            return Some(server_id.to_string());
        }

        if server_uuid_exists {
            debug!(
                "Console container resolved to uuid {} (serverId {}), container is stopped",
                server_uuid, server_id
            );
            return Some(server_uuid.to_string());
        }

        None
    }

    pub(crate) async fn resolve_container_id(&self, server_id: &str, server_uuid: &str) -> String {
        self.resolve_console_container_id(server_id, server_uuid)
            .await
            .unwrap_or_default()
    }

    pub(crate) async fn cleanup_all_server_containers(
        &self,
        server_id: &str,
        server_uuid: &str,
    ) -> AgentResult<()> {
        let mut cleaned = 0;

        for container_name in &[server_id, server_uuid] {
            if self.runtime.container_exists(container_name).await {
                info!(
                    "Found container {} for server {}, removing during cleanup",
                    container_name, server_id
                );
                self.stop_monitor_task(server_id).await;
                if self
                    .runtime
                    .is_container_running(container_name)
                    .await
                    .unwrap_or(false)
                {
                    if let Err(e) = self.runtime.stop_container(container_name, 10).await {
                        warn!(
                            "Failed to stop container {}: {}, attempting kill",
                            container_name, e
                        );
                        let _ = self.runtime.kill_container(container_name, "SIGKILL").await;
                    }
                }
                if self.runtime.container_exists(container_name).await {
                    if let Err(e) = self.runtime.remove_container(container_name).await {
                        warn!("Failed to remove container {}: {}", container_name, e);
                        self.report_error(
                            ErrorLevel::Warn,
                            "agent:delete_server",
                            &format!("Failed to remove container {}: {}", container_name, e),
                            None,
                            None,
                        )
                        .await;
                    } else {
                        cleaned += 1;
                    }
                }
            }
        }

        if cleaned > 0 {
            info!("Cleaned up {} containers for server {}", cleaned, server_id);
            self.emit_console_output(
                server_id,
                "system",
                &format!(
                    "[Catalyst] Cleaned up {} container(s) during error state cleanup.\n",
                    cleaned
                ),
            )
            .await?;
        }

        Ok(())
    }

    pub(crate) async fn stop_monitor_task(&self, server_id: &str) {
        stop_registered_monitor(&self.monitor_tasks, tokio::task::try_id(), server_id).await;
    }

    pub(crate) async fn stop_log_streams_for_server(&self, server_id: &str) {
        let prefix = format!("{}:", server_id);
        let mut streams = match self.active_log_streams.lock() {
            Ok(g) => g,
            Err(p) => p.into_inner(),
        };
        // Collect container ids before aborting so we can drop their byte cursors.
        // Without this, a recreated container reusing the same id would resume at
        // a stale high offset (or 0-after-shrink) incorrectly across reinstalls.
        let keys: Vec<String> = streams
            .keys()
            .filter(|key| key.starts_with(&prefix))
            .cloned()
            .collect();
        let container_ids: Vec<String> = keys
            .iter()
            .filter_map(|key| key.split_once(':').map(|(_, cid)| cid.to_string()))
            .collect();
        for key in keys {
            if let Some(handle) = streams.remove(&key) {
                handle.abort();
            }
        }
        drop(streams);
        if !container_ids.is_empty() {
            let mut offsets = match self.log_stream_offsets.lock() {
                Ok(g) => g,
                Err(p) => p.into_inner(),
            };
            for cid in container_ids {
                offsets.remove(&cid);
            }
        }
    }

    pub(crate) async fn restart_console_streams(&self) {
        let containers = match self.runtime.list_containers().await {
            Ok(c) => c,
            Err(e) => {
                warn!(
                    "Failed to list containers for console stream restart: {}",
                    e
                );
                return;
            }
        };
        let mut restarted = 0;
        for container in containers {
            if !container.status.contains("Up") || !container.managed {
                continue;
            }
            let server_id = normalize_container_name(&container.names);
            if server_id.is_empty() {
                continue;
            }
            // spawn_log_stream deduplicates internally, so this is safe to call
            // even if streams are already active (e.g. after a transient disconnect).
            self.spawn_log_stream(&server_id, &container.id);
            // Emit a system message so the frontend has a chance to re-associate
            // the console subscription with this new agent session.
            let _ = self
                .emit_console_output(
                    &server_id,
                    "system",
                    "[Catalyst] Agent reconnected. Console stream resumed.\n",
                )
                .await;
            restarted += 1;
        }
        if restarted > 0 {
            info!(
                "Restarted console streams for {} running container(s)",
                restarted
            );
        }
    }

    pub(crate) fn spawn_exit_monitor(&self, server_id: &str, container_id: &str) {
        let handler = self.clone();
        let server_id = server_id.to_string();
        let container_id = container_id.to_string();
        // #441: remember who is replacing the monitor. A restart runs inside the
        // old monitor task, and this replacement must not abort that task.
        let caller = tokio::task::try_id();
        tokio::spawn(async move {
            // Atomically replace the monitor task while holding the lock to prevent race conditions
            let mut tasks = handler.monitor_tasks.write().await;
            if let Some(existing) = tasks.remove(&server_id) {
                if may_abort_monitor(caller, existing.id()) {
                    existing.abort();
                }
            }
            // Clone for the inner task to avoid borrow checker issues
            let monitor_handler = handler.clone();
            let monitor_server_id = server_id.clone();
            let monitor_container_id = container_id.clone();
            // Use containerd's event stream API for immediate exit notifications
            // This replaces polling and provides instant notification when containers exit
            let monitor = tokio::spawn(async move {
                // #439: sample the cgroup OOM-kill counter for this run, so an
                // exit 137 can be attributed to the kernel OOM killer — or
                // honestly reported as "cause unknown" — instead of being
                // assumed to be OOM. The cgroup disappears shortly after the
                // exit, hence the periodic samples plus a final read at exit.
                let oom = OomEvidenceSampler::start(
                    monitor_handler.runtime.clone(),
                    &monitor_container_id,
                )
                .await;

                // Use containerd's event stream API for immediate exit notifications
                // This replaces polling and provides instant notification when containers exit
                let event_stream = match monitor_handler
                    .runtime
                    .subscribe_to_container_events(&monitor_container_id)
                    .await
                {
                    Ok(stream) => stream,
                    Err(e) => {
                        error!(
                            "Failed to subscribe to events for {}: {}. Falling back to polling.",
                            monitor_container_id, e
                        );
                        // Fallback to polling if event stream fails
                        loop {
                            // #440: a failed liveness lookup is not an exit.
                            // Only a confirmed stop starts crash handling; an
                            // inconclusive answer keeps polling.
                            match monitor_handler
                                .runtime
                                .container_liveness(&monitor_container_id)
                                .await
                            {
                                ContainerLiveness::Running => {}
                                ContainerLiveness::Unknown => {
                                    debug!(
                                        "Liveness of {} unknown; keeping the last confirmed state and retrying",
                                        monitor_container_id
                                    );
                                }
                                ContainerLiveness::Stopped => {
                                    let exit_code = monitor_handler
                                        .runtime
                                        .get_container_exit_code(&monitor_container_id)
                                        .await
                                        .unwrap_or(None);
                                    let evidence = oom.at_exit(
                                        monitor_handler
                                            .runtime
                                            .container_oom_kills(&monitor_container_id)
                                            .await,
                                    );
                                    let reason = exit_reason_for(exit_code, evidence.as_deref());
                                    monitor_handler
                                        .handle_container_exit(
                                            &monitor_server_id,
                                            &monitor_container_id,
                                            &reason,
                                            exit_code,
                                            evidence.as_deref(),
                                        )
                                        .await;
                                    break;
                                }
                            }
                            tokio::time::sleep(Duration::from_secs(2)).await;
                        }
                        oom.stop();
                        // The monitor was never aborted (it may have run the
                        // restart), so drop its own registration here (#441).
                        deregister_monitor(
                            &monitor_handler.monitor_tasks,
                            tokio::task::try_id(),
                            &monitor_server_id,
                        )
                        .await;
                        return;
                    }
                };

                // Take the event receiver from the containerd stream
                let mut receiver = event_stream.receiver;

                // Record the live task's PID. containerd's event service
                // REPLAYS its event backlog to every new subscriber, so the
                // stream starts with (among others) this container's PREVIOUS
                // task exit events — identical container ID, different PID.
                // Exit events whose PID differs from the live task are replay
                // noise, not a real exit of the current process.
                let live_pid = monitor_handler
                    .runtime
                    .get_container_task_pid(&monitor_container_id)
                    .await
                    .unwrap_or_else(|e| {
                        warn!(
                            "Failed to query live task pid for {}: {} — PID filtering disabled for this monitor",
                            monitor_container_id, e
                        );
                        None
                    });
                if let Some(pid) = live_pid {
                    debug!(
                        "Exit monitor for {}: watching task pid {}",
                        monitor_container_id, pid
                    );
                }

                // Read events from containerd gRPC streaming
                while let Ok(Some(envelope)) = receiver.message().await {
                    debug!(
                        "Container {} event topic: {}",
                        monitor_container_id, envelope.topic
                    );

                    // The subscription is node-wide (server-side containerd
                    // filters are unreliable across versions), so decode the
                    // envelope and only react to task exit events that belong
                    // to THIS container AND this task's PID. Container-ID
                    // mismatches are other containers' events; PID mismatches
                    // are backlog replays of previous task generations.
                    let Some(task_event) =
                        crate::runtime_manager::container_ops::match_task_exit_event(
                            &envelope,
                            &monitor_container_id,
                            live_pid,
                        )
                    else {
                        continue;
                    };

                    // Belt and braces: confirm the task is really gone before
                    // declaring an exit. A genuine exit event is immediately
                    // followed by task reaping, so this is true for real
                    // exits and false for anything we misclassified.
                    if monitor_handler
                        .runtime
                        .is_container_running(&monitor_container_id)
                        .await
                        .unwrap_or(false)
                    {
                        warn!(
                            "Exit event received for {} but container still running — ignoring stale event",
                            monitor_container_id
                        );
                        continue;
                    }

                    // Prefer the exit status carried by the event itself —
                    // querying the task service afterwards races with task
                    // reaping (delete) and can return None.
                    let exit_code = Some(task_event.exit_status as i32);
                    let evidence = oom.at_exit(
                        monitor_handler
                            .runtime
                            .container_oom_kills(&monitor_container_id)
                            .await,
                    );
                    let reason =
                        container_exit_reason(task_event.exit_status as i32, evidence.as_deref());
                    monitor_handler
                        .handle_container_exit(
                            &monitor_server_id,
                            &monitor_container_id,
                            &reason,
                            exit_code,
                            evidence.as_deref(),
                        )
                        .await;
                    break;
                }

                // Clean up (the sampler must not outlive the run)
                oom.stop();
                drop(receiver);
                // #441: when this monitor ran the automatic restart it was not
                // aborted, so it drops its own registration (a newer monitor
                // registered by the restart keeps its own entry).
                deregister_monitor(
                    &monitor_handler.monitor_tasks,
                    tokio::task::try_id(),
                    &monitor_server_id,
                )
                .await;
            });
            tasks.insert(server_id, monitor);
            // Lock is held until end of scope, ensuring atomic operation
        });
    }

    async fn handle_container_exit(
        &self,
        server_id: &str,
        _container_id: &str,
        reason: &str,
        exit_code: Option<i32>,
        oom_evidence: Option<&str>,
    ) {
        // Clean up port tracking for this server
        self.server_ports.write().await.remove(server_id);
        self.server_health_state.write().await.remove(server_id);

        // Check for EULA requirement before considering auto-restart or crash.
        // If eula.txt exists but is not accepted, pause and prompt the user.
        // The template can opt out of this Minecraft-specific policy (#394).
        let (server_uuid, eula_enabled) = {
            let msgs = self.start_server_messages.read().await;
            let msg = msgs.get(server_id);
            let uuid = msg
                .and_then(|m| m.get("serverUuid"))
                .and_then(|v| v.as_str())
                .map(|s| s.to_string());
            let eula_enabled = msg
                .and_then(|m| m.get("template"))
                .and_then(|t| t.as_object())
                .map(|t| {
                    crate::runtime_policy::RuntimePolicy::from_template(t)
                        .eula
                        .enabled
                })
                .unwrap_or(true);
            (uuid, eula_enabled)
        };

        if eula_enabled {
            if let Some(ref uuid) = server_uuid {
                // Jail-aware resolve: a container-planted `eula.txt` symlink must
                // not make the agent read an arbitrary host file as root.
                let eula_path = self
                    .file_manager
                    .resolve_path_async(uuid, "eula.txt")
                    .await
                    .ok();
                if let Some(eula_path) = eula_path.filter(|p| p.exists()) {
                    if let Ok(content) = tokio::fs::read_to_string(&eula_path).await {
                        if !content.to_lowercase().contains("eula=true") {
                            info!(
                                "EULA not accepted for server {} (exit {:?}), pausing",
                                server_id, exit_code
                            );
                            let _ = self
                                .emit_console_output(
                                    server_id,
                                    "system",
                                    "[Catalyst] Server stopped: Minecraft EULA must be accepted before starting.\n",
                                )
                                .await;
                            let _ = self
                                .emit_eula_required(
                                    server_id,
                                    uuid,
                                    &content,
                                    &self.config.server.data_dir.join(uuid).to_string_lossy(),
                                )
                                .await;
                            return;
                        }
                    }
                }
            }
        }

        // Check if auto-restart is configured and allowed
        let should_restart = {
            let configs = self.auto_restart_configs.read().await;
            if let Some(config) = configs.get(server_id) {
                if !config.enabled {
                    false
                } else {
                    let mut trackers = self.restart_trackers.write().await;
                    let tracker = trackers.entry(server_id.to_string()).or_default();
                    tracker.record_and_check(
                        config.max_restarts,
                        Duration::from_secs(config.window_secs),
                    )
                }
            } else {
                false
            }
        };

        if should_restart {
            let config = {
                self.auto_restart_configs
                    .read()
                    .await
                    .get(server_id)
                    .cloned()
                    .unwrap_or_default()
            };
            let _ = self
                .emit_console_output(
                    server_id,
                    "system",
                    &format!(
                        "[Catalyst] Container exited ({}) — auto-restarting in {}s...\n",
                        reason, config.delay_secs
                    ),
                )
                .await;
            tokio::time::sleep(Duration::from_secs(config.delay_secs)).await;

            // Retrieve the stored start message and re-invoke start_server_with_details
            let start_msg = {
                self.start_server_messages
                    .read()
                    .await
                    .get(server_id)
                    .cloned()
            };

            if let Some(msg) = start_msg {
                info!(
                    "Auto-restarting server {} after crash (exit {:?})",
                    server_id, exit_code
                );
                // Agent-initiated restart: announce the transient state so the
                // panel does not jump straight to running/error. Backend-
                // commanded starts set STARTING themselves and are unaffected.
                let _ = self
                    .emit_server_state_update(server_id, "starting", None, None, None)
                    .await;
                if let Err(e) = self.start_server_with_details(&msg).await {
                    warn!("Auto-restart failed for {}: {}", server_id, e);
                    self.report_error(
                        ErrorLevel::Error,
                        "agent:auto_restart",
                        &format!("Auto-restart failed for {}: {}", server_id, e),
                        None,
                        None,
                    )
                    .await;
                    let _ = self
                        .emit_console_output(
                            server_id,
                            "system",
                            &format!("[Catalyst] Auto-restart failed: {}\n", e),
                        )
                        .await;
                    self.emit_exit_console_hint(server_id, exit_code, oom_evidence)
                        .await;
                    // Still emit crashed since auto-restart failed, and say why
                    // so the panel shows the reason the restart did not happen.
                    let _ = self
                        .emit_server_state_update(
                            server_id,
                            "crashed",
                            Some(format!("{} — auto-restart failed: {}", reason, e)),
                            None,
                            exit_code,
                        )
                        .await;
                }
            } else {
                // No stored start message — fall back to normal crash reporting
                self.emit_exit_console_hint(server_id, exit_code, oom_evidence)
                    .await;
                let _ = self
                    .emit_server_state_update(
                        server_id,
                        "crashed",
                        Some(reason.to_string()),
                        None,
                        exit_code,
                    )
                    .await;
            }
        } else {
            // Check if we were rate-limited
            let rate_limited = {
                let configs = self.auto_restart_configs.read().await;
                if let Some(config) = configs.get(server_id) {
                    if config.enabled {
                        let trackers = self.restart_trackers.read().await;
                        if let Some(tracker) = trackers.get(server_id) {
                            tracker.timestamps.len() as u32 >= config.max_restarts
                        } else {
                            false
                        }
                    } else {
                        false
                    }
                } else {
                    false
                }
            };

            if rate_limited {
                let _ = self
                    .emit_console_output(
                        server_id,
                        "system",
                        "[Catalyst] Auto-restart skipped: rate limit reached (too many crashes in window).\n",
                    )
                    .await;
            }

            self.emit_exit_console_hint(server_id, exit_code, oom_evidence)
                .await;

            let _ = self
                .emit_server_state_update(
                    server_id,
                    "crashed",
                    Some(reason.to_string()),
                    None,
                    exit_code,
                )
                .await;
        }
    }

    /// Print the console hint that matches what the agent actually knows about
    /// the exit: the OOM-killer advice only when the cgroup counter confirmed
    /// one, the neutral 137 explanation otherwise (#439).
    async fn emit_exit_console_hint(
        &self,
        server_id: &str,
        exit_code: Option<i32>,
        oom_evidence: Option<&str>,
    ) {
        if let Some(hint) = exit_code.and_then(|code| exit_console_hint(code, oom_evidence)) {
            let _ = self.emit_console_output(server_id, "system", hint).await;
        }
    }

    pub(crate) fn spawn_log_stream(&self, server_id: &str, container_id: &str) {
        let stream_key = format!("{}:{}", server_id, container_id);
        let prefix = format!("{}:", server_id);

        // If this exact stream is already running, do nothing. Every console command
        // used to call spawn_log_stream, which aborted + restarted the tail from byte 0
        // and re-emitted the entire log file (OpenJDK banner, etc.) on each keystroke.
        {
            let streams = match self.active_log_streams.lock() {
                Ok(g) => g,
                Err(p) => p.into_inner(),
            };
            if let Some(existing) = streams.get(&stream_key) {
                if !existing.is_finished() {
                    debug!(
                        "Log stream already active for {} (container {}), skipping respawn",
                        server_id, container_id
                    );
                    return;
                }
            }
        }

        let handler = self.clone();
        let server_id = server_id.to_string();
        let container_id = container_id.to_string();
        let stream_key_for_task = stream_key.clone();

        let handle = tokio::spawn(async move {
            // Rotate logs if they exceed the size limit
            rotate_logs(&handler.config.server.console_log_dir, &container_id).await;

            if let Err(err) = handler
                .stream_container_logs(&server_id, &container_id)
                .await
            {
                error!(
                    "Failed to stream logs for server {} (container {}): {}",
                    server_id, container_id, err
                );
                handler
                    .report_error(
                        crate::error_reporter::ErrorLevel::Warn,
                        "agent:log_stream",
                        &format!(
                            "Log stream for server {} (container {}) ended with error: {}",
                            server_id, container_id, err
                        ),
                        None,
                        Some(serde_json::json!({ "serverId": server_id })),
                    )
                    .await;
                let _ = handler
                    .emit_console_output(
                        &server_id,
                        "system",
                        &format!("[Catalyst] Log stream error: {}\n", err),
                    )
                    .await;
            }

            // Remove ourselves if we are still the registered task for this key.
            let mut streams = match handler.active_log_streams.lock() {
                Ok(g) => g,
                Err(p) => p.into_inner(),
            };
            if let Some(existing) = streams.get(&stream_key_for_task) {
                if existing.is_finished() {
                    streams.remove(&stream_key_for_task);
                }
            }
        });

        // Register synchronously: abort other tails for this server (e.g. installer →
        // game container transition), but never the brand-new handle we just spawned.
        // Same-key active stream was already short-circuited above.
        let mut streams = match self.active_log_streams.lock() {
            Ok(g) => g,
            Err(p) => p.into_inner(),
        };
        let stale: Vec<String> = streams
            .keys()
            .filter(|key| key.starts_with(&prefix) && *key != &stream_key)
            .cloned()
            .collect();
        for key in stale {
            if let Some(old) = streams.remove(&key) {
                old.abort();
            }
        }
        // Replace a finished same-key entry if present.
        if let Some(old) = streams.remove(&stream_key) {
            old.abort();
        }
        streams.insert(stream_key, handle);
    }

    async fn stream_container_logs(&self, server_id: &str, container_id: &str) -> AgentResult<()> {
        let _log_stream = self.runtime.spawn_log_stream(container_id).await?;
        let base = self.config.server.console_log_dir.join(container_id);
        let stdout_path = base.join("stdout");
        let stderr_path = base.join("stderr");

        // Log initial file state for diagnostics
        let stdout_exists = stdout_path.exists();
        let stderr_exists = stderr_path.exists();
        let stdout_meta = tokio::fs::metadata(&stdout_path).await.ok();
        let stderr_meta = tokio::fs::metadata(&stderr_path).await.ok();
        let stdout_len = stdout_meta.as_ref().map(|m| m.len()).unwrap_or(0);
        let stderr_len = stderr_meta.as_ref().map(|m| m.len()).unwrap_or(0);
        info!(
            "Console log stream started for server {} (container {}) — stdout: exists={} size={:?}, stderr: exists={} size={:?}",
            server_id,
            container_id,
            stdout_exists,
            stdout_meta.as_ref().map(|m| m.len()),
            stderr_exists,
            stderr_meta.as_ref().map(|m| m.len()),
        );

        // Resume from last emitted offset when known so a restarted tail does not
        // re-broadcast historical content. On first sighting start at 0 so the
        // initial stream still delivers startup output (OpenJDK banner, etc.)
        // exactly once; subsequent restarts use the saved cursor.
        // If the file shrank (truncate/rotate/recreate), fall back to 0.
        let (mut stdout_pos, mut stderr_pos) = {
            let offsets = match self.log_stream_offsets.lock() {
                Ok(g) => g,
                Err(p) => p.into_inner(),
            };
            match offsets.get(container_id).copied() {
                Some((out, err)) => {
                    let out = if out > stdout_len { 0 } else { out };
                    let err = if err > stderr_len { 0 } else { err };
                    (out, err)
                }
                None => (0, 0),
            }
        };
        // Persist the starting point immediately so a crash mid-stream still advances.
        {
            let mut offsets = match self.log_stream_offsets.lock() {
                Ok(g) => g,
                Err(p) => p.into_inner(),
            };
            offsets.insert(container_id.to_string(), (stdout_pos, stderr_pos));
        }

        let mut loop_count = 0u32;
        let mut running = true;
        let mut next_state_poll = std::time::Instant::now();

        // Tail the stdout/stderr files
        loop {
            loop_count += 1;
            if std::time::Instant::now() >= next_state_poll {
                running = self
                    .runtime
                    .is_container_running(container_id)
                    .await
                    .unwrap_or(false);
                next_state_poll = std::time::Instant::now() + CONSOLE_STATE_POLL_INTERVAL;
            }
            let mut had_data = false;
            // P1-25: console_output is dropped when no live connection exists,
            // so hold the read offsets while the socket is down — skip reads
            // entirely; the log files themselves buffer the gap and a
            // reconnect re-reads and re-emits it. The idle poll cadence below
            // keeps this from spinning hot, and nothing accumulates in memory.
            let writer_live = self.has_live_writer().await;

            if writer_live {
                match read_new_tail_bytes(&stdout_path, &mut stdout_pos).await {
                    Ok(new_text) => {
                        if !new_text.is_empty() {
                            let (lines, trailing) = shell_utils::split_terminal_lines(&new_text);
                            let processed_len = new_text.len() - trailing.len();
                            let mut batch = String::new();
                            let mut delivered = true;
                            for line in lines {
                                batch.push_str(&line);
                                batch.push('\n');
                                if batch.len() >= MAX_CONSOLE_BATCH_BYTES {
                                    if !self
                                        .emit_console_output(server_id, "stdout", &batch)
                                        .await?
                                    {
                                        delivered = false;
                                        break;
                                    }
                                    batch.clear();
                                }
                            }
                            if delivered && !batch.is_empty() {
                                delivered = self
                                    .emit_console_output(server_id, "stdout", &batch)
                                    .await?;
                            }
                            if delivered {
                                stdout_pos += processed_len as u64;
                                had_data = true;
                                debug!(
                                    "server {} stdout: read {} bytes, emitted {} bytes, pos now {}",
                                    server_id,
                                    new_text.len(),
                                    processed_len,
                                    stdout_pos
                                );
                            } else {
                                // Undelivered bytes stay below the offset and
                                // are retried on a later iteration.
                                debug!(
                                    "server {} stdout: read {} bytes, delivery incomplete — holding pos {}",
                                    server_id,
                                    new_text.len(),
                                    stdout_pos
                                );
                            }
                        }
                    }
                    Err(e) => {
                        if loop_count <= 5 {
                            warn!("server {} stdout read error: {}", server_id, e);
                        }
                    }
                }

                match read_new_tail_bytes(&stderr_path, &mut stderr_pos).await {
                    Ok(new_text) => {
                        if !new_text.is_empty() {
                            let (lines, trailing) = shell_utils::split_terminal_lines(&new_text);
                            let processed_len = new_text.len() - trailing.len();
                            let mut batch = String::new();
                            let mut delivered = true;
                            for line in lines {
                                batch.push_str(&line);
                                batch.push('\n');
                                if batch.len() >= MAX_CONSOLE_BATCH_BYTES {
                                    if !self
                                        .emit_console_output(server_id, "stderr", &batch)
                                        .await?
                                    {
                                        delivered = false;
                                        break;
                                    }
                                    batch.clear();
                                }
                            }
                            if delivered && !batch.is_empty() {
                                delivered = self
                                    .emit_console_output(server_id, "stderr", &batch)
                                    .await?;
                            }
                            if delivered {
                                stderr_pos += processed_len as u64;
                                had_data = true;
                                debug!(
                                    "server {} stderr: read {} bytes, emitted {} bytes, pos now {}",
                                    server_id,
                                    new_text.len(),
                                    processed_len,
                                    stderr_pos
                                );
                            } else {
                                debug!(
                                    "server {} stderr: read {} bytes, delivery incomplete — holding pos {}",
                                    server_id,
                                    new_text.len(),
                                    stderr_pos
                                );
                            }
                        }
                    }
                    Err(e) => {
                        if loop_count <= 5 {
                            warn!("server {} stderr read error: {}", server_id, e);
                        }
                    }
                }
            }

            if had_data {
                let mut offsets = match self.log_stream_offsets.lock() {
                    Ok(g) => g,
                    Err(p) => p.into_inner(),
                };
                offsets.insert(container_id.to_string(), (stdout_pos, stderr_pos));
            }

            // Periodic status log every 50 iterations (~10 seconds) when no data
            if loop_count.is_multiple_of(50) && !had_data {
                let stdout_size = tokio::fs::metadata(&stdout_path)
                    .await
                    .ok()
                    .map(|m| m.len());
                let stderr_size = tokio::fs::metadata(&stderr_path)
                    .await
                    .ok()
                    .map(|m| m.len());
                debug!(
                    "server {} console stream alive (loop {}): running={}, stdout_size={:?}, stderr_size={:?}, stdout_pos={}, stderr_pos={}",
                    server_id, loop_count, running, stdout_size, stderr_size, stdout_pos, stderr_pos
                );
            }

            if !running {
                if !writer_live {
                    // P1-25: flushing now would drop the trailing lines. Wait
                    // for a reconnect so the final output is delivered, then
                    // end the stream. Throttled: an outage can last hours.
                    if loop_count.is_multiple_of(50) {
                        debug!(
                            "server {} stopped while backend disconnected — deferring final console flush",
                            server_id
                        );
                    }
                } else {
                    info!(
                        "server {} container stopped — flushing trailing console data",
                        server_id
                    );
                    // Container stopped — flush any trailing partial lines too
                    tokio::time::sleep(Duration::from_millis(100)).await;
                    let mut flushed = true;
                    if let Ok(content) = tokio::fs::read_to_string(&stdout_path).await {
                        if (stdout_pos as usize) < content.len() {
                            let new_text = &content[stdout_pos as usize..];
                            let (lines, trailing) = shell_utils::split_terminal_lines(new_text);
                            let mut batch = String::new();
                            let mut delivered = true;
                            for line in lines {
                                batch.push_str(&line);
                                batch.push('\n');
                                if batch.len() >= MAX_CONSOLE_BATCH_BYTES {
                                    if !self
                                        .emit_console_output(server_id, "stdout", &batch)
                                        .await?
                                    {
                                        delivered = false;
                                        break;
                                    }
                                    batch.clear();
                                }
                            }
                            if delivered && !trailing.is_empty() {
                                batch.push_str(trailing);
                                batch.push('\n');
                            }
                            if delivered && !batch.is_empty() {
                                delivered = self
                                    .emit_console_output(server_id, "stdout", &batch)
                                    .await?;
                            }
                            if delivered {
                                stdout_pos = content.len() as u64;
                            } else {
                                flushed = false;
                            }
                        }
                    }
                    if let Ok(content) = tokio::fs::read_to_string(&stderr_path).await {
                        if (stderr_pos as usize) < content.len() {
                            let new_text = &content[stderr_pos as usize..];
                            let (lines, trailing) = shell_utils::split_terminal_lines(new_text);
                            let mut batch = String::new();
                            let mut delivered = true;
                            for line in lines {
                                batch.push_str(&line);
                                batch.push('\n');
                                if batch.len() >= MAX_CONSOLE_BATCH_BYTES {
                                    if !self
                                        .emit_console_output(server_id, "stderr", &batch)
                                        .await?
                                    {
                                        delivered = false;
                                        break;
                                    }
                                    batch.clear();
                                }
                            }
                            if delivered && !trailing.is_empty() {
                                batch.push_str(trailing);
                                batch.push('\n');
                            }
                            if delivered && !batch.is_empty() {
                                delivered = self
                                    .emit_console_output(server_id, "stderr", &batch)
                                    .await?;
                            }
                            if delivered {
                                stderr_pos = content.len() as u64;
                            } else {
                                flushed = false;
                            }
                        }
                    }
                    if flushed {
                        // Persist final offsets so a later respawn does not re-emit the flush.
                        {
                            let mut offsets = match self.log_stream_offsets.lock() {
                                Ok(g) => g,
                                Err(p) => p.into_inner(),
                            };
                            offsets.insert(container_id.to_string(), (stdout_pos, stderr_pos));
                        }
                        info!(
                            "Console log stream ended for server {} (container {}) after {} loops",
                            server_id, container_id, loop_count
                        );
                        break;
                    }
                    // Some trailing data was not delivered: keep the offsets
                    // and retry the flush once the socket is back.
                }
            }

            tokio::time::sleep(Duration::from_millis(if had_data { 50 } else { 200 })).await;
        }

        Ok(())
    }

    pub(crate) async fn handle_console_input(&self, msg: &Value) -> AgentResult<()> {
        let server_id = msg["serverId"]
            .as_str()
            .ok_or_else(|| AgentError::InvalidRequest("Missing serverId".to_string()))?;

        let data = msg["data"]
            .as_str()
            .ok_or_else(|| AgentError::InvalidRequest("Missing data".to_string()))?;

        let server_uuid = msg
            .get("serverUuid")
            .and_then(|value| value.as_str())
            .unwrap_or(server_id);
        info!(
            "Received console input for server {} (uuid {}), bytes={}",
            server_id,
            server_uuid,
            data.len()
        );
        let container_id = self.resolve_container_id(server_id, server_uuid).await;
        if container_id.is_empty() {
            let err =
                AgentError::ContainerError(format!("Container not found for server {}", server_id));
            let _ = self
                .emit_console_output(
                    server_id,
                    "stderr",
                    &format!("[Catalyst] Console input failed: {}\n", err),
                )
                .await;
            return Err(err);
        }

        // SEC-7: never log substituted bodies — length only.
        debug!(
            "Console input for {} (container {}): {} bytes",
            server_id,
            container_id,
            data.len()
        );

        self.spawn_log_stream(server_id, &container_id);

        // Send to container stdin
        if let Err(err) = self.runtime.send_input(&container_id, data).await {
            let _ = self
                .emit_console_output(
                    server_id,
                    "stderr",
                    &format!("[Catalyst] Console input failed: {}\n", err),
                )
                .await;
            return Err(err);
        }

        info!(
            "Console input delivered for server {} to container {}",
            server_id, container_id
        );

        Ok(())
    }
}

#[cfg(test)]
mod monitor_cancellation_tests {
    use super::{deregister_monitor, may_abort_monitor, stop_registered_monitor};
    use std::collections::HashMap;
    use std::sync::Arc;
    use tokio::sync::RwLock;

    type MonitorTasks = RwLock<HashMap<String, tokio::task::JoinHandle<()>>>;

    /// #441: the exit monitor runs the automatic restart, and that restart's
    /// cleanup asks for the monitor to stop. The task must survive its own
    /// cleanup so it can create the replacement container and report failure.
    #[tokio::test]
    async fn cleanup_from_the_monitor_itself_does_not_cancel_the_restart() {
        let tasks: Arc<MonitorTasks> = Arc::new(RwLock::new(HashMap::new()));
        let (registered_tx, registered_rx) = tokio::sync::oneshot::channel::<()>();
        let (stop_tx, stop_rx) = tokio::sync::oneshot::channel::<bool>();
        let restart_completed = Arc::new(std::sync::atomic::AtomicBool::new(false));

        // Stand-in for the monitor task: registers itself, then asks (like the
        // restart's cleanup does) for this server's monitor to stop.
        let task = {
            let tasks = tasks.clone();
            let restart_completed = restart_completed.clone();
            tokio::spawn(async move {
                let _ = registered_rx.await;
                let stopped = stop_registered_monitor(&tasks, tokio::task::try_id(), "srv-1").await;
                // …and keeps running, as the restart does after cleanup.
                tokio::time::sleep(std::time::Duration::from_millis(20)).await;
                restart_completed.store(true, std::sync::atomic::Ordering::SeqCst);
                let _ = stop_tx.send(stopped);
            })
        };
        let monitor_id = task.id();
        tasks.write().await.insert("srv-1".to_string(), task);
        registered_tx.send(()).unwrap();

        // The task must not be cancelled: this is the regression.
        let stopped = tokio::time::timeout(std::time::Duration::from_secs(5), stop_rx)
            .await
            .expect("monitor task was cancelled by its own cleanup")
            .unwrap();
        assert!(!stopped, "monitor aborted itself");
        assert!(
            restart_completed.load(std::sync::atomic::Ordering::SeqCst),
            "monitor did not finish its restart"
        );
        // The registration is kept so a later stop can still cancel a restart.
        assert_eq!(
            tasks.read().await.get("srv-1").map(|h| h.id()),
            Some(monitor_id)
        );

        let handle = tasks.write().await.remove("srv-1").unwrap();
        handle.await.unwrap();
    }

    /// A stop from another task still aborts the monitor (panel stop, delete).
    #[tokio::test]
    async fn a_stop_from_another_task_still_aborts_the_monitor() {
        let tasks: Arc<MonitorTasks> = Arc::new(RwLock::new(HashMap::new()));
        let task = tokio::spawn(async {
            // Long enough that only an abort can end it.
            tokio::time::sleep(std::time::Duration::from_secs(3600)).await;
        });
        tasks.write().await.insert("srv-2".to_string(), task);

        assert!(stop_registered_monitor(&tasks, tokio::task::try_id(), "srv-2").await);
        assert!(tasks.read().await.get("srv-2").is_none());
    }

    /// The monitor registration must be released by the task that owns it, and
    /// left in place when a newer monitor has replaced it.
    #[tokio::test]
    async fn monitor_deregisters_only_its_own_registration() {
        let tasks: Arc<MonitorTasks> = Arc::new(RwLock::new(HashMap::new()));
        let own = tokio::spawn(async {});
        let own_id = own.id();
        tasks.write().await.insert("srv-3".to_string(), own);

        // A different task must not remove the registration.
        let other = tokio::spawn(async {});
        deregister_monitor(&tasks, Some(other.id()), "srv-3").await;
        assert_eq!(
            tasks.read().await.get("srv-3").map(|h| h.id()),
            Some(own_id)
        );
        other.await.unwrap();

        // The owning task removes it.
        deregister_monitor(&tasks, Some(own_id), "srv-3").await;
        assert!(tasks.read().await.get("srv-3").is_none());
        // Idempotent.
        deregister_monitor(&tasks, Some(own_id), "srv-3").await;
    }

    #[test]
    fn only_a_foreign_task_may_abort_a_monitor() {
        // No caller (outside a task) and any non-matching id may abort; the
        // monitor never aborts itself.
        let rt = tokio::runtime::Builder::new_current_thread()
            .build()
            .unwrap();
        let (a, b) = rt.block_on(async {
            let a = tokio::spawn(async {}).id();
            let b = tokio::spawn(async {}).id();
            (a, b)
        });
        assert!(!may_abort_monitor(Some(a), a));
        assert!(may_abort_monitor(Some(b), a));
        assert!(may_abort_monitor(None, a));
    }
}

#[cfg(test)]
mod console_tail_tests {
    use super::read_new_tail_bytes;

    #[tokio::test]
    async fn reads_only_bytes_appended_since_pos() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("stdout");
        tokio::fs::write(&path, "hello\n").await.unwrap();
        let mut pos = 0u64;
        let text = read_new_tail_bytes(&path, &mut pos).await.unwrap();
        assert_eq!(text, "hello\n");
        // The helper leaves pos to the caller on a successful read.
        assert_eq!(pos, 0);
        pos += text.len() as u64;
        // No new data → empty read, pos unchanged.
        let text = read_new_tail_bytes(&path, &mut pos).await.unwrap();
        assert!(text.is_empty());
        assert_eq!(pos, 6);
        // Append → only the new bytes come back.
        tokio::fs::write(&path, "hello\nworld\n").await.unwrap();
        let text = read_new_tail_bytes(&path, &mut pos).await.unwrap();
        assert_eq!(text, "world\n");
    }

    #[tokio::test]
    async fn resets_pos_when_file_shrinks() {
        // Rotation/truncation: pos beyond the new EOF restarts from 0.
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("stdout");
        tokio::fs::write(&path, "0123456789").await.unwrap();
        let mut pos = 10u64;
        tokio::fs::write(&path, "new\n").await.unwrap();
        let text = read_new_tail_bytes(&path, &mut pos).await.unwrap();
        assert_eq!(pos, 0);
        assert_eq!(text, "new\n");
    }

    #[tokio::test]
    async fn skips_non_utf8_chunk_to_eof() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("stdout");
        tokio::fs::write(&path, b"ok\n\xff\xfebad").await.unwrap();
        let mut pos = 0u64;
        let text = read_new_tail_bytes(&path, &mut pos).await.unwrap();
        assert!(text.is_empty());
        // Undecodable chunk skipped instead of wedging the tail on it.
        assert_eq!(pos, 8);
    }

    #[tokio::test]
    async fn held_pos_rereads_same_bytes() {
        // P1-25: when output could not be delivered, the caller holds pos;
        // the next poll must return the same bytes (plus new appends) so a
        // reconnect re-emits the gap.
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("stdout");
        tokio::fs::write(&path, "line1\n").await.unwrap();
        let mut pos = 0u64;
        let first = read_new_tail_bytes(&path, &mut pos).await.unwrap();
        assert_eq!(first, "line1\n");
        // Delivery failed → pos stays 0; more data appends meanwhile.
        tokio::fs::write(&path, "line1\nline2\n").await.unwrap();
        let second = read_new_tail_bytes(&path, &mut pos).await.unwrap();
        assert_eq!(second, "line1\nline2\n");
    }

    #[tokio::test]
    async fn preserves_utf8_split_across_appends() {
        use tokio::io::AsyncWriteExt;
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("stdout");
        tokio::fs::write(&path, b"first\n\xf0\x9f").await.unwrap();
        let mut pos = 0;
        let prefix = read_new_tail_bytes(&path, &mut pos).await.unwrap();
        assert_eq!(prefix, "first\n");
        assert_eq!(pos, 0);
        pos += prefix.len() as u64;

        let mut file = tokio::fs::OpenOptions::new()
            .append(true)
            .open(&path)
            .await
            .unwrap();
        file.write_all(b"\xa6\x80\n").await.unwrap();
        file.flush().await.unwrap();
        let suffix = read_new_tail_bytes(&path, &mut pos).await.unwrap();
        assert_eq!(suffix, "\u{1f980}\n");
        assert_eq!(pos, prefix.len() as u64);
    }
}
