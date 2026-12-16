use base64::Engine;
use futures::stream::SplitSink;
use futures::{SinkExt, StreamExt};
use nix::sys::signal::{Signal, kill};
use nix::unistd::Pid;
use regex::Regex;
use reqwest::Url;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::OnceLock;
use std::time::{Duration, Instant};
use sysinfo::{Networks, System};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt};
use tokio::sync::{RwLock, Semaphore, broadcast};
use tokio_tungstenite::connect_async_with_config;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::protocol::WebSocketConfig;
use tracing::{debug, error, info, warn};

use crate::atomic_write;
use crate::backup_crypto;
use crate::config::CniNetworkConfig;
use crate::error_reporter::{DEDUP_WINDOW_SECS, ErrorLevel};
use crate::shell_utils;
use crate::{
    AgentConfig, AgentError, AgentResult, ContainerdRuntime, FileManager, FirewallManager,
    NetworkManager, StorageManager,
    runtime_manager::{ContainerLiveness, parse_ctr_event_line, rotate_logs},
};

#[cfg(test)]
mod protocol_fixtures;

/// Process-wide slot for layers that hold no `WebSocketHandler` reference —
/// currently the SFTP server — to push unsolicited control-plane events.
///
/// A bounded notification queue owns no handler reference. One worker shares
/// the live write slot and disk buffer, avoiding one detached task per SFTP
/// mutation when the panel is slow or disconnected.
#[derive(Clone)]
pub struct OutboundEventChannel {
    sender: tokio::sync::mpsc::Sender<String>,
}

static OUTBOUND_EVENT_CHANNEL: OnceLock<OutboundEventChannel> = OnceLock::new();

/// Publish the outbound event channel. Idempotent: the agent runs exactly one
/// handler, and `write`/`storage_manager` are shared with it by `Arc`, so the
/// first registration stays valid for the whole process.
pub fn install_outbound_event_channel(
    write: Arc<RwLock<Option<Arc<tokio::sync::Mutex<WsWrite>>>>>,
    storage_manager: Arc<StorageManager>,
    backend_connected: Arc<RwLock<bool>>,
) {
    let (sender, mut receiver) = tokio::sync::mpsc::channel::<String>(256);
    if OUTBOUND_EVENT_CHANNEL
        .set(OutboundEventChannel { sender })
        .is_err()
    {
        return;
    }
    tokio::spawn(async move {
        while let Some(payload_text) = receiver.recv().await {
            let writer = loop {
                // Lock ordering: `write` (#1) before `backend_connected` (#15).
                // Snapshot the writer first, then the connection state, so
                // reconnect cannot publish a new pre-auth sink under an old
                // authenticated state. Do not hold guards across sends.
                let writer = { write.read().await.clone() };
                let connected = *backend_connected.read().await;
                if writer.is_none() || connected {
                    break writer;
                }
                // A socket exists but its nonce handshake is not accepted yet.
                // Keep this advisory event in the bounded queue until verified,
                // or buffer it once teardown clears the failed socket.
                tokio::time::sleep(Duration::from_millis(50)).await;
            };
            if let Some(ws) = writer {
                if send_ws_with_timeout(&ws, Message::Text(payload_text.clone().into()))
                    .await
                    .is_ok()
                {
                    continue;
                }
                warn!("Outbound event WS send failed; buffering for replay");
            }
            if let Err(e) = storage_manager.append_buffered_event(&payload_text).await {
                warn!("Failed to buffer outbound event for replay: {}", e);
            }
        }
    });
}

/// Fire-and-forget dispatch of an already-serialized event payload.
///
/// Returns `false` when uninstalled, shutting down, or the 256-event queue is
/// full. File-change notifications are advisory: dropping one must never fail
/// the file operation. Critical lifecycle events use send_or_buffer_event.
/// Enqueue is nonblocking and does not spawn another Tokio task.
pub fn dispatch_outbound_event(payload_text: String) -> bool {
    OUTBOUND_EVENT_CHANNEL
        .get()
        .is_some_and(|channel| channel.sender.try_send(payload_text).is_ok())
}

pub(crate) type WsStream =
    tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;
pub(crate) type WsWrite = SplitSink<WsStream, Message>;
pub(crate) const CONTAINER_SERVER_DIR: &str = "/data";
pub(crate) use crate::ownership::chown_tree as chown_to_container_user;
pub(crate) const MAX_BACKUP_UPLOAD_BYTES: u64 = 10 * 1024 * 1024 * 1024; // 10GB
pub(crate) const MAX_RESTORE_STREAM_BYTES: u64 = 10 * 1024 * 1024 * 1024; // 10 GB, matches MAX_BACKUP_UPLOAD_BYTES
pub(crate) const BACKUP_UPLOAD_INACTIVITY_TIMEOUT: Duration = Duration::from_secs(600); // 10 minutes
/// Maximum number of buffered control-plane events (error reports, critical
/// state updates) replayed after a reconnect. Oldest overflow is dropped.
pub(crate) const MAX_EVENT_REPLAY: usize = 200;
pub(crate) const MAX_CONSOLE_BATCH_BYTES: usize = 32768; // Max bytes to batch into a single console_output message
pub(crate) const MAX_EVENT_SUBSCRIBE_FAILURES: u32 = 10; // Give up on event monitor after this many consecutive failures
/// SEC-C-01: maximum wall time for the whole pre-auth handshake phase. A peer
/// that never proves the key cannot keep the socket open indefinitely by
/// drip-feeding Pings under the per-frame read-idle timeout.
pub(crate) const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(30);
/// TCP connect + TLS + WS handshake. A hung DNS/NAT must not stall the reconnect loop.
pub(crate) const WS_CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
/// Individual WS frame send. A half-open TCP write can block until this fires.
pub(crate) const WS_SEND_TIMEOUT: Duration = Duration::from_secs(10);
/// No inbound frame (including pong) for this long → treat the socket as dead
/// and reconnect. Backend heartbeat timeout is 60s; stay under that.
pub(crate) const WS_READ_IDLE_TIMEOUT: Duration = Duration::from_secs(45);
pub(crate) const WS_HEARTBEAT_INTERVAL: Duration = Duration::from_secs(15);
/// SEC-C-01/C-04 one-way auth + replay: agent-generated nonce echoed by panel
/// with HMAC over (nonce, nodeId) keyed by the node api_key.
pub(crate) const MAX_REPLAY_IDS: usize = 5000;
/// Accept inbound timestamps within ±5 minutes (milliseconds skew window).
pub(crate) const REPLAY_WINDOW_MILLIS: i64 = 5 * 60 * 1000;
/// SEC-H-03: panel retryAfter clamp ceiling (seconds).
pub(crate) const MAX_RETRY_AFTER_SECS: u64 = 300;
/// SEC-H-03: cap consecutive auth lockouts before forcing a longer cool-down.
pub(crate) const MAX_CONSEC_LOCKOUTS: u32 = 5;
/// SEC-H-04: operator ceiling for panel-driven maxUploadBytes (10 GiB).
pub(crate) const OPERATOR_MAX_UPLOAD_BYTES: u64 = 10 * 1024 * 1024 * 1024;
/// SEC-H-04: agent log line clamp range 1..=5000.
pub(crate) const MAX_AGENT_LOG_LINES: usize = 5000;
/// SEC-H-01: global in-flight command bound (try_acquire → busy response).
pub(crate) const MAX_INFLIGHT_COMMANDS: usize = 32;
/// SEC-H-04/05: chunk size for file_operation read responses (base64 chunks).
pub(crate) const FILE_READ_CHUNK_BYTES: usize = 512 * 1024;

/// SEC-C-01/C-04: agent-generated handshake nonce echoed by the panel with a
/// keyed tag. Tag = sha256(api_key || nonce || node_id) hex, compared in
/// constant time. sha2 is already a dependency; no new crates needed.
pub(crate) fn generate_handshake_nonce() -> String {
    // rand 0.10: rand::random() is the stable entry point (no RngCore import).
    let v: u128 = rand::random();
    format!("{:032x}", v)
}

pub fn compute_handshake_tag(api_key: &str, nonce: &str, node_id: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(api_key.as_bytes());
    hasher.update(nonce.as_bytes());
    hasher.update(node_id.as_bytes());
    hasher
        .finalize()
        .iter()
        .map(|b| format!("{:02x}", b))
        .collect()
}

fn constant_time_eq(a: &str, b: &str) -> bool {
    let (ab, bb) = (a.as_bytes(), b.as_bytes());
    if ab.len() != bb.len() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in ab.iter().zip(bb.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

pub(crate) fn verify_handshake_response(
    api_key: &str,
    nonce: &str,
    node_id: &str,
    echoed_nonce: Option<&str>,
    tag: Option<&str>,
) -> bool {
    let (Some(echoed), Some(tag)) = (echoed_nonce, tag) else {
        return false;
    };
    if echoed != nonce {
        return false;
    }
    constant_time_eq(&compute_handshake_tag(api_key, nonce, node_id), tag)
}

/// Build the first frame the agent sends after connecting.
///
/// # Why the reusable key is still in this frame (issue #455)
///
/// The panel stores only an HMAC/SHA verifier of each node API key and checks a
/// *presented* key against it, so there is no challenge the panel can pose that
/// would let the agent prove knowledge of the key before sending it: any
/// challenge derived from the stored verifier would make a database leak
/// auth-equivalent (an attacker could answer it offline). Removing the reusable
/// key from this frame therefore needs a storage redesign (per-connection
/// tickets signed by a panel key, or a mutual-TLS/pinned-key transport), not a
/// change to this message.
///
/// Until then the exposure is made visible instead of silent: the transport
/// policy decides whether cleartext `ws://` is allowed
/// ([`crate::net_utils::is_allowed_insecure_ws_host`]), and
/// [`insecure_transport_warning`] names the peer in the journal whenever the key
/// travels in cleartext. `nonce` is agent-generated and must be remembered so
/// the panel's echo can be verified ([`verify_handshake_response`]).
pub(crate) fn build_handshake_frame(
    auth_token: &str,
    node_id: &str,
    token_type: &str,
    agent_version: &str,
    nonce: &str,
) -> Value {
    json!({
        "type": "node_handshake",
        "token": auth_token,
        "nodeId": node_id,
        "agentVersion": agent_version,
        "tokenType": token_type,
        "protocolVersion": "1.0",
        "nonce": nonce,
    })
}

/// True when a backend URL uses cleartext `ws://` (i.e. the handshake frame
/// carries the node API key without transport encryption).
///
/// Used by the #455 tests; [`insecure_transport_warning`] is what the connect
/// path calls.
#[cfg_attr(not(test), allow(dead_code))]
pub(crate) fn is_cleartext_ws_url(backend_url: &str) -> bool {
    Url::parse(backend_url).is_ok_and(|url| url.scheme() == "ws")
}

/// Journal text for a cleartext `ws://` connection, or `None` for `wss://`.
///
/// Returns `(level_is_error, message)`. The message names the peer and says the
/// node API key is sent in cleartext; it is ERROR when the operator overrode the
/// public-address block with `CATALYST_ALLOW_INSECURE_WS=1` for a host that is
/// not loopback/private (an exposure the agent would otherwise refuse), and a
/// prominent WARN for the allowed loopback/private-LAN case.
///
/// Pure so the wording and level are covered by tests.
pub(crate) fn insecure_transport_warning(
    backend_url: &str,
    allow_insecure_override: bool,
) -> Option<(bool, String)> {
    let url = Url::parse(backend_url).ok()?;
    if url.scheme() != "ws" {
        return None;
    }
    let host = url.host_str().unwrap_or("<unknown>");
    let port = url
        .port_or_known_default()
        .map(|p| p.to_string())
        .unwrap_or_else(|| "?".to_string());
    let private_peer = crate::net_utils::is_allowed_insecure_ws_host(host);

    if allow_insecure_override && !private_peer {
        return Some((
            true,
            format!(
                "INSECURE TRANSPORT: CATALYST_ALLOW_INSECURE_WS=1 forces cleartext ws:// to peer {host}:{port}, \
                 which is not a loopback or private address. The node API key is sent in cleartext in the \
                 handshake frame and can be captured by anyone on the network path. Use wss:// (see issue #455)."
            ),
        ));
    }

    Some((
        false,
        format!(
            "Insecure transport: connecting over cleartext ws:// to peer {host}:{port}. \
             The node API key is sent in cleartext in the first handshake frame and is reusable; \
             anyone able to observe this path can take over the node. Use wss:// (see issue #455)."
        ),
    ))
}

/// SEC-C-04: bounded LRU of seen requestIds (5k) for replay rejection.
pub(crate) struct ReplayCache {
    order: VecDeque<String>,
    set: HashSet<String>,
}

impl ReplayCache {
    pub(crate) fn new() -> Self {
        Self {
            order: VecDeque::new(),
            set: HashSet::new(),
        }
    }

    /// Returns true when `id` was already seen (duplicate → reject).
    pub(crate) fn insert_or_duplicate(&mut self, id: &str) -> bool {
        if self.set.contains(id) {
            return true;
        }
        self.set.insert(id.to_string());
        self.order.push_back(id.to_string());
        while self.order.len() > MAX_REPLAY_IDS {
            if let Some(old) = self.order.pop_front() {
                self.set.remove(&old);
            }
        }
        false
    }
}

/// SEC-C-04: 5-minute timestamp window check (millis). Missing timestamps are
/// allowed (legacy panel messages); present-but-skewed ones are rejected.
pub(crate) fn timestamp_in_window(ts_millis: i64, now_millis: i64) -> bool {
    (now_millis - ts_millis).abs() <= REPLAY_WINDOW_MILLIS
}

/// SEC-H-03: clamp panel retryAfter to 300s ceiling + small jitter.
/// Returns (clamped_secs, was_clamped).
pub(crate) fn clamp_retry_after(raw_secs: u64) -> (u64, bool) {
    if raw_secs > MAX_RETRY_AFTER_SECS {
        (MAX_RETRY_AFTER_SECS, true)
    } else {
        // ±10% jitter so many agents don't reconnect in lockstep.
        let jitter_span = (raw_secs / 10).max(1);
        let raw = rand::random::<u64>() % (jitter_span * 2 + 1);
        let jitter_delta = raw.abs_diff(jitter_span);
        let jittered = if raw >= jitter_span {
            raw_secs.saturating_add(jitter_delta)
        } else {
            raw_secs.saturating_sub(jitter_delta)
        }
        .clamp(1, MAX_RETRY_AFTER_SECS);
        (jittered, false)
    }
}

/// SEC-H-04: clamp panel maxUploadBytes to the operator ceiling.
/// Rejects 0 and values above the 10 GiB cap (caller keeps previous limit).
pub(crate) fn clamp_panel_upload_limit(bytes: u64) -> Option<u64> {
    if bytes == 0 || bytes > OPERATOR_MAX_UPLOAD_BYTES {
        None
    } else {
        Some(bytes)
    }
}

/// SEC-H-04: clamp agent log line counts to 1..=5000.
pub(crate) fn clamp_agent_log_lines(lines: u64) -> usize {
    (lines as usize).clamp(1, MAX_AGENT_LOG_LINES)
}

/// Parse and validate an optional RFC3339 time window from an agent_logs request.
/// Returns canonical (since, until) strings; invalid or missing values become None.
pub(crate) fn parse_log_time_window(msg: &Value) -> (Option<String>, Option<String>) {
    fn parse(v: Option<&Value>) -> Option<(String, time::OffsetDateTime)> {
        let dt = crate::clock::parse_rfc3339(v?.as_str()?)?;
        Some((crate::clock::format_rfc3339(dt), dt))
    }

    let since = parse(msg.get("since"));
    let until = parse(msg.get("until"));
    if let (Some((_, s)), Some((_, u))) = (&since, &until) {
        // An inverted window is meaningless; drop both bounds.
        if s >= u {
            return (None, None);
        }
    }
    (since.map(|(s, _)| s), until.map(|(u, _)| u))
}

/// SEC-H-04: deny-list for agent_config_update. These keys re-point the agent
/// binary source, config persistence, network fabric, or file access and must
/// never change via a panel message unless `allowUnsafe=true` (with backup +
/// audit). Matching is substring-based on the raw TOML content so renamed
/// tables/keys cannot slip past an exact-path check.
pub(crate) fn config_update_denied_markers() -> &'static [&'static str] {
    &[
        "release_repo",
        "trust_panel_builds",
        "config_path",
        "cni_",
        "systemd",
        "sftp",
    ]
}

/// Panel round-trip: the read view redacts server.api_key, so a save that
/// changes only other keys sends "[REDACTED]" back. Substitute the live key
/// from the on-disk config (line-preserving, so comments survive); when no
/// live key exists the content is untouched and the validator still rejects
/// the placeholder.
pub(crate) fn restore_redacted_api_key(content: &str, live_config: &str) -> String {
    // NOTE: str::parse::<toml::Value>() only parses a single TOML value, not
    // a document — document parsing needs toml::from_str.
    let needs_restore = toml::from_str::<toml::Value>(content)
        .ok()
        .and_then(|v| {
            v.get("server")?
                .get("api_key")?
                .as_str()?
                .to_string()
                .into()
        })
        .is_some_and(|k: String| k.trim() == "[REDACTED]");
    if !needs_restore {
        return content.to_string();
    }
    let live_key: Option<String> = toml::from_str::<toml::Value>(live_config)
        .ok()
        .and_then(|v| {
            v.get("server")?
                .get("api_key")?
                .as_str()?
                .to_string()
                .into()
        })
        .filter(|k: &String| !k.trim().is_empty() && k.trim() != "[REDACTED]");
    let live_key = match live_key {
        Some(k) => k,
        None => return content.to_string(),
    };
    let escaped = live_key.replace('\\', "\\\\").replace('"', "\\\"");
    let mut out = Vec::new();
    let mut in_server = false;
    let mut done = false;
    for line in content.lines() {
        let trimmed = line.trim();
        if trimmed.starts_with('[') {
            in_server = trimmed == "[server]";
            out.push(line.to_string());
            continue;
        }
        if in_server
            && !done
            && !trimmed.starts_with('#')
            && trimmed.split('=').next().map(str::trim) == Some("api_key")
        {
            out.push(format!("api_key = \"{}\"", escaped));
            done = true;
            continue;
        }
        out.push(line.to_string());
    }
    // Preserve the trailing newline state of the input.
    let mut restored = out.join("\n");
    if content.ends_with('\n') {
        restored.push('\n');
    }
    restored
}

pub(crate) fn validate_agent_config_update(
    content: &str,
    allow_unsafe: bool,
) -> Result<(), String> {
    let lower = content.to_lowercase();
    // Never accept a redacted placeholder as the real api_key — it would
    // lock the node out (or worse, become a known shared secret).
    if let Ok(parsed) = content.parse::<toml::Value>() {
        if let Some(key) = parsed
            .get("server")
            .and_then(|s| s.get("api_key"))
            .and_then(|v| v.as_str())
            && key.trim() == "[REDACTED]"
        {
            return Err("server.api_key must not be [REDACTED]".to_string());
        }
    } else if lower.contains("[redacted]") && lower.contains("api_key") {
        return Err("server.api_key must not be [REDACTED]".to_string());
    }
    if !allow_unsafe {
        for marker in config_update_denied_markers() {
            if lower.contains(marker) {
                return Err(format!(
                    "agent_config_update denies '{}' without allowUnsafe (backup + audit required)",
                    marker
                ));
            }
        }
    }
    Ok(())
}

/// Patch `containerd.allow_host_network` in a config.toml document while
/// preserving comments and formatting: replace the key inside [containerd]
/// when present, otherwise insert it into that section, otherwise append the
/// section. The panel drives this via `set_host_network`.
pub(crate) fn apply_host_network_setting(content: &str, enabled: bool) -> String {
    let value = if enabled { "true" } else { "false" };
    let mut out: Vec<String> = Vec::new();
    let mut in_containerd = false;
    let mut seen_containerd = false;
    let mut done = false;

    for line in content.lines() {
        let trimmed = line.trim();
        if trimmed.starts_with('[') {
            // Leaving [containerd] without the key: append it before the next
            // section header so it stays inside the right table.
            if in_containerd && !done {
                out.push(format!("allow_host_network = {}", value));
                done = true;
            }
            in_containerd = trimmed == "[containerd]";
            seen_containerd |= in_containerd;
            out.push(line.to_string());
            continue;
        }
        if in_containerd
            && !done
            && !trimmed.starts_with('#')
            && trimmed.split('=').next().map(str::trim) == Some("allow_host_network")
        {
            out.push(format!("allow_host_network = {}", value));
            done = true;
            continue;
        }
        out.push(line.to_string());
    }

    if !done {
        if in_containerd {
            out.push(format!("allow_host_network = {}", value));
        } else if !seen_containerd {
            out.push(String::new());
            out.push("[containerd]".to_string());
            out.push(format!("allow_host_network = {}", value));
        }
    }

    let mut patched = out.join("\n");
    if content.ends_with('\n') {
        patched.push('\n');
    }
    patched
}
pub(crate) const OOM_KILL_REASON: &str = "Killed by system OOM killer (cgroup memory limit exceeded). JVM off-heap (direct buffers, metaspace, threads) counts toward the limit — increase Memory allocation.";
pub(crate) const OOM_KILL_CONSOLE_HINT: &str = "[Catalyst] Killed by system OOM killer — container exceeded its memory allocation. Increase the server Memory allocation. JVM heap is auto-capped below the allocation so off-heap (direct memory, metaspace, threads) fits.\n";
/// Exit code of a process killed by SIGKILL — the OOM killer and `kill -9` alike.
pub(crate) const SIGKILL_EXIT_CODE: i32 = 137;
pub(crate) const SIGKILL_UNKNOWN_CAUSE_HINT: &str = "[Catalyst] Exited with code 137 (cause unknown). 137 means SIGKILL: either the kernel OOM killer or an external kill. Check `dmesg | grep -i oom` on the node to tell them apart.\n";
/// Cadence of the cgroup OOM-kill counter sample while a container runs.
const OOM_SAMPLE_INTERVAL: Duration = Duration::from_secs(5);

/// cgroup `oom_kill` counter of one container run, sampled when the exit
/// monitor attached and again on exit (#439).
///
/// Exit code 137 only says the process took a SIGKILL; the counter rising
/// during the run is what confirms the kernel OOM killer as the source.
/// `None` readings (no cgroup found, no memory controller) never count as
/// evidence either way.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub(crate) struct OomKillTracking {
    at_start: Option<u64>,
    latest: Option<u64>,
}

impl OomKillTracking {
    pub(crate) fn new(at_start: Option<u64>) -> Self {
        Self {
            at_start,
            latest: at_start,
        }
    }

    /// Record a reading taken while the container ran.
    pub(crate) fn observe(&mut self, count: Option<u64>) {
        if count.is_some() {
            self.latest = count;
        }
    }

    /// Evidence that the OOM killer acted during this run, or `None` when
    /// the counters do not show it. `on_exit` is a reading taken at exit
    /// time and wins over the periodic sample when the cgroup still exists.
    pub(crate) fn evidence(&self, on_exit: Option<u64>) -> Option<String> {
        let start = self.at_start?;
        let end = on_exit.or(self.latest)?;
        (end > start).then(|| {
            format!(
                "cgroup memory.events oom_kill rose from {} to {} during this run",
                start, end
            )
        })
    }
}

/// Signal name for the `128 + n` exit code convention containerd uses when
/// the init process died from a signal.
fn signal_name_for_exit_code(code: i32) -> Option<&'static str> {
    Some(match code {
        129 => "SIGHUP",
        130 => "SIGINT",
        131 => "SIGQUIT",
        134 => "SIGABRT",
        135 => "SIGBUS",
        136 => "SIGFPE",
        SIGKILL_EXIT_CODE => "SIGKILL",
        139 => "SIGSEGV",
        143 => "SIGTERM",
        _ => return None,
    })
}

/// Reason text for a container exit, claiming only what the agent knows
/// (#439). An OOM kill is claimed when `oom_evidence` confirms it; exit
/// code 137 on its own is reported as a cause unknown.
pub(crate) fn container_exit_reason(exit_code: i32, oom_evidence: Option<&str>) -> String {
    if exit_code == SIGKILL_EXIT_CODE {
        return match oom_evidence {
            Some(evidence) => format!("{} Confirmed: {}.", OOM_KILL_REASON, evidence),
            None => "Exited with code 137 (SIGKILL; cause unknown): the kernel OOM killer and an external kill both report 137 — check `dmesg | grep -i oom` on the node to tell them apart.".to_string(),
        };
    }
    match signal_name_for_exit_code(exit_code) {
        Some(signal) => format!("Container exited with code {} ({})", exit_code, signal),
        None => format!("Container exited with code {}", exit_code),
    }
}

/// Console hint to print after an exit. The memory-allocation advice is
/// given only when an OOM kill is confirmed; a bare 137 gets the neutral
/// explanation instead.
pub(crate) fn exit_console_hint(
    exit_code: i32,
    oom_evidence: Option<&str>,
) -> Option<&'static str> {
    if exit_code != SIGKILL_EXIT_CODE {
        return None;
    }
    match oom_evidence {
        Some(_) => Some(OOM_KILL_CONSOLE_HINT),
        None => Some(SIGKILL_UNKNOWN_CAUSE_HINT),
    }
}

/// Reason for an exit whose code may be unavailable (the polling fallback
/// cannot always read the task's exit status).
pub(crate) fn exit_reason_for(exit_code: Option<i32>, oom_evidence: Option<&str>) -> String {
    match exit_code {
        Some(code) => container_exit_reason(code, oom_evidence),
        None => "Container exited (exit status unavailable)".to_string(),
    }
}

/// Samples a container's cgroup `oom_kill` counter for as long as its exit
/// monitor runs (#439): baselined on attach, sampled periodically, read one
/// last time at exit while the cgroup usually still exists.
pub(crate) struct OomEvidenceSampler {
    tracking: std::sync::Arc<std::sync::Mutex<OomKillTracking>>,
    sampler: tokio::task::JoinHandle<()>,
}

impl OomEvidenceSampler {
    pub(crate) async fn start(
        runtime: std::sync::Arc<crate::ContainerdRuntime>,
        container_id: &str,
    ) -> Self {
        let tracking = std::sync::Arc::new(std::sync::Mutex::new(OomKillTracking::new(
            runtime.container_oom_kills(container_id).await,
        )));
        let sampler = {
            let tracking = tracking.clone();
            let container_id = container_id.to_string();
            tokio::spawn(async move {
                loop {
                    tokio::time::sleep(OOM_SAMPLE_INTERVAL).await;
                    let count = runtime.container_oom_kills(&container_id).await;
                    if let Ok(mut tracking) = tracking.lock() {
                        tracking.observe(count);
                    }
                }
            })
        };
        Self { tracking, sampler }
    }

    /// Stop sampling and report the evidence, preferring a reading taken at
    /// exit time (`on_exit`) over the last periodic one.
    pub(crate) fn at_exit(&self, on_exit: Option<u64>) -> Option<String> {
        self.stop();
        let tracking = match self.tracking.lock() {
            Ok(tracking) => *tracking,
            Err(poisoned) => *poisoned.into_inner(),
        };
        tracking.evidence(on_exit)
    }

    pub(crate) fn stop(&self) {
        self.sampler.abort();
    }
}

// ---------------------------------------------------------------------------
// Typed message structs for hot-path serialization (avoids json! allocation)
// ---------------------------------------------------------------------------

#[derive(serde::Serialize)]
#[allow(non_snake_case)]
pub(crate) struct ConsoleOutput<'a> {
    #[serde(rename = "type")]
    ty: &'static str,
    serverId: &'a str,
    stream: &'a str,
    data: &'a str,
    timestamp: i64,
}

#[derive(serde::Serialize)]
#[allow(non_snake_case)]
pub(crate) struct ServerStateUpdate<'a> {
    #[serde(rename = "type")]
    ty: &'static str,
    serverId: &'a str,
    state: &'a str,
    timestamp: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    portBindings: Option<HashMap<u16, u16>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    exitCode: Option<i32>,
}

#[derive(serde::Serialize)]
#[allow(non_snake_case)]
pub(crate) struct EulaRequired<'a> {
    #[serde(rename = "type")]
    ty: &'static str,
    serverId: &'a str,
    serverUuid: &'a str,
    eulaText: &'a str,
    serverDir: &'a str,
    timestamp: i64,
}

#[derive(serde::Serialize)]
#[allow(non_snake_case)]
pub(crate) struct HealthReport<'a> {
    #[serde(rename = "type")]
    ty: &'static str,
    nodeId: &'a str,
    timestamp: i64,
    agentVersion: &'a str,
    cpuPercent: f32,
    memoryUsageMb: u64,
    memoryTotalMb: u64,
    diskUsageMb: u64,
    diskTotalMb: u64,
    containerCount: usize,
    uptimeSeconds: u64,
    networkRxBytes: u64,
    networkTxBytes: u64,
    /// Effective CPU set containers may use on this node (`"0-15"`,
    /// `"0-15,32-47"`), for panel-side pin validation. Omitted when unknown —
    /// older panels ignore the key, so this stays additive.
    #[serde(skip_serializing_if = "Option::is_none")]
    hostCpuSet: Option<&'a str>,
}

#[derive(serde::Serialize)]
#[allow(non_snake_case)]
pub(crate) struct ResourceStats<'a> {
    #[serde(rename = "type")]
    ty: &'static str,
    serverUuid: &'a str,
    cpuPercent: f64,
    memoryUsageMb: u64,
    networkRxBytes: u64,
    networkTxBytes: u64,
    /// Additive wire field (#444): absent when the network counters belong to
    /// this server, `"node"` when the server shares the host network
    /// namespace and only node-wide totals exist, `"unknown"` when the
    /// namespace could not be determined.
    #[serde(skip_serializing_if = "Option::is_none")]
    networkScope: Option<&'static str>,
    diskIoMb: u64,
    /// Additive wire fields: split block read/write throughput in MiB.
    /// Older panels ignore unknown JSON keys; absent when None.
    #[serde(skip_serializing_if = "Option::is_none")]
    diskReadMb: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    diskWriteMb: Option<u64>,
    diskUsageMb: u64,
    diskTotalMb: u64,
    /// Cumulative CFS throttled time (usec) from cpu.stat. Deltas over the
    /// sample window reveal throttle stalls that average CPU% hides: a
    /// fully throttled cgroup still accrues usage_usec at quota rate, so
    /// the CPU graph shows a tidy flat line while ticks freeze.
    #[serde(skip_serializing_if = "Option::is_none")]
    cpuThrottledUsec: Option<u64>,
    /// Cumulative nr_throttled / nr_periods ratio (0.0-1.0), sampled from
    /// cpu.stat at the same moment as cpuThrottledUsec.
    #[serde(skip_serializing_if = "Option::is_none")]
    cpuThrottledRatio: Option<f64>,
    timestamp: i64,
}

#[derive(serde::Serialize)]
#[allow(non_snake_case)]
pub(crate) struct ResourceStatsEntry {
    serverUuid: String,
    cpuPercent: f64,
    memoryUsageMb: u64,
    networkRxBytes: u64,
    networkTxBytes: u64,
    /// See ResourceStats: the scope of the network counters (#444).
    #[serde(skip_serializing_if = "Option::is_none")]
    networkScope: Option<&'static str>,
    diskIoMb: u64,
    /// Additive wire fields: split block read/write throughput in MiB.
    /// Older panels ignore unknown JSON keys; absent when None.
    #[serde(skip_serializing_if = "Option::is_none")]
    diskReadMb: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    diskWriteMb: Option<u64>,
    diskUsageMb: u64,
    diskTotalMb: u64,
    /// See ResourceStats: cumulative throttled time and throttle ratio
    /// from cpu.stat; None on cgroup v1 (no usage/throttle fields there).
    #[serde(skip_serializing_if = "Option::is_none")]
    cpuThrottledUsec: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    cpuThrottledRatio: Option<f64>,
    timestamp: i64,
}

#[derive(serde::Serialize)]
#[allow(non_snake_case)]
pub(crate) struct ResourceStatsBatch {
    #[serde(rename = "type")]
    ty: &'static str,
    metrics: Vec<ResourceStatsEntry>,
    timestamp: i64,
}

#[derive(serde::Serialize)]
#[allow(non_snake_case)]
pub(crate) struct ServerStateSync<'a> {
    #[serde(rename = "type")]
    ty: &'static str,
    serverUuid: &'a str,
    containerId: &'a str,
    state: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    exitCode: Option<i32>,
    timestamp: i64,
}

#[derive(serde::Serialize)]
#[allow(non_snake_case)]
pub(crate) struct DiscoveredServer<'a> {
    containerId: &'a str,
    image: &'a str,
    status: &'a str,
    labels: &'a HashMap<String, String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    networkMode: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    memoryLimitMb: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    cpuCores: Option<u64>,
    /// CPU pin (cpuset) the container was created with, when it has one.
    #[serde(skip_serializing_if = "Option::is_none")]
    cpuCpus: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    startupCommand: Option<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    envVarNames: Vec<String>,
}

#[derive(serde::Serialize)]
#[allow(non_snake_case)]
pub(crate) struct DiscoveredServers<'a> {
    #[serde(rename = "type")]
    ty: &'static str,
    nodeId: &'a str,
    containers: Vec<DiscoveredServer<'a>>,
    timestamp: i64,
}

#[derive(Clone, Debug)]
pub(crate) struct StopPolicy {
    stop_command: Option<String>,
    stop_signal: String,
}

impl Default for StopPolicy {
    fn default() -> Self {
        Self {
            stop_command: None,
            stop_signal: "SIGTERM".to_string(),
        }
    }
}

pub(crate) fn parse_stop_policy(msg: &Value) -> StopPolicy {
    let mut policy = StopPolicy::default();
    let Some(template) = msg.get("template").and_then(Value::as_object) else {
        return policy;
    };

    if let Some(command) = template
        .get("stopCommand")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        policy.stop_command = Some(command.to_string());
    }

    if let Some(raw_signal) = template
        .get("sendSignalTo")
        .and_then(Value::as_str)
        .map(str::trim)
    {
        let normalized = raw_signal.to_ascii_uppercase();
        if matches!(normalized.as_str(), "SIGTERM" | "SIGINT") {
            policy.stop_signal = normalized;
        }
    }

    policy
}

pub(crate) struct BackupUploadSession {
    file: tokio::fs::File,
    path: PathBuf,
    bytes_written: u64,
    last_activity: tokio::time::Instant,
}

/// Configuration for automatic container restart on crash.
#[derive(Clone, Debug)]
pub(crate) struct AutoRestartConfig {
    enabled: bool,
    delay_secs: u64,
    max_restarts: u32,
    window_secs: u64,
}

impl Default for AutoRestartConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            delay_secs: 10,
            max_restarts: 5,
            window_secs: 60,
        }
    }
}

/// Tracks restart attempts within a time window to prevent infinite loops.
#[derive(Default)]
pub(crate) struct RestartTracker {
    timestamps: VecDeque<Instant>,
}

/// In-memory agent self-update progress, reported via `agent_update_status`.
#[derive(Debug, Clone, Default)]
pub(crate) struct AgentUpdateState {
    pub status: String,
    pub progress: u8,
    pub target_version: Option<String>,
    pub error: Option<String>,
    pub started_at: Option<String>,
}

/// Redact secret values from agent config TOML before returning over the wire.
/// Falls back to line-based redaction if the content is not valid TOML.
pub(crate) fn redact_agent_config_secrets(content: &str) -> String {
    const SECRET_KEYS: &[&str] = &[
        "api_key",
        "apikey",
        "token",
        "secret",
        "password",
        "passwd",
        "private_key",
        "privatekey",
        "auth_token",
        "webhook_secret",
    ];

    fn is_secret_key(key: &str) -> bool {
        let lower = key.to_ascii_lowercase();
        SECRET_KEYS
            .iter()
            .any(|s| lower == *s || lower.ends_with(&format!("_{s}")) || lower.contains(s))
    }

    fn redact_value(value: &mut toml::Value) {
        match value {
            toml::Value::Table(table) => {
                let keys: Vec<String> = table.keys().cloned().collect();
                for key in keys {
                    if is_secret_key(&key) {
                        table.insert(key, toml::Value::String("[REDACTED]".to_string()));
                    } else if let Some(child) = table.get_mut(&key) {
                        redact_value(child);
                    }
                }
            }
            toml::Value::Array(arr) => {
                for item in arr.iter_mut() {
                    redact_value(item);
                }
            }
            _ => {}
        }
    }

    match content.parse::<toml::Value>() {
        Ok(mut value) => {
            redact_value(&mut value);
            // Prefer original formatting style via toml::to_string
            toml::to_string_pretty(&value).unwrap_or_else(|_| content.to_string())
        }
        Err(_) => {
            // Line-based fallback for malformed files
            content
                .lines()
                .map(|line| {
                    let trimmed = line.trim_start();
                    if let Some((key, _rest)) = trimmed.split_once('=') {
                        let key_clean = key.trim().trim_matches('"');
                        if is_secret_key(key_clean) {
                            let indent_len = line.len() - trimmed.len();
                            return format!(
                                "{}{} = \"[REDACTED]\"",
                                &line[..indent_len],
                                key.trim()
                            );
                        }
                    }
                    line.to_string()
                })
                .collect::<Vec<_>>()
                .join("\n")
        }
    }
}

impl RestartTracker {
    fn record_and_check(&mut self, max: u32, window: Duration) -> bool {
        let now = Instant::now();
        // Evict timestamps outside the window
        while let Some(front) = self.timestamps.front() {
            if now.duration_since(*front) > window {
                self.timestamps.pop_front();
            } else {
                break;
            }
        }
        if self.timestamps.len() as u32 >= max {
            return false; // Rate-limited
        }
        self.timestamps.push_back(now);
        true
    }
}

pub(crate) fn parse_auto_restart_config(msg: &Value) -> AutoRestartConfig {
    let mut config = AutoRestartConfig::default();
    let Some(ar) = msg.get("autoRestart").and_then(Value::as_object) else {
        return config;
    };
    config.enabled = ar.get("enabled").and_then(Value::as_bool).unwrap_or(false);
    config.delay_secs = ar
        .get("delay")
        .and_then(Value::as_u64)
        .unwrap_or(config.delay_secs);
    config.max_restarts = ar
        .get("maxRestarts")
        .and_then(Value::as_u64)
        .unwrap_or(config.max_restarts as u64) as u32;
    config.window_secs = ar
        .get("windowSecs")
        .and_then(Value::as_u64)
        .unwrap_or(config.window_secs);
    config
}

pub struct WebSocketHandler {
    pub(crate) config: Arc<AgentConfig>,
    pub(crate) runtime: Arc<ContainerdRuntime>,
    pub(crate) file_manager: Arc<FileManager>,
    pub(crate) storage_manager: Arc<StorageManager>,
    pub(crate) network_manager: NetworkManager,
    pub(crate) backend_connected: Arc<RwLock<bool>>,
    pub(crate) write: Arc<RwLock<Option<Arc<tokio::sync::Mutex<WsWrite>>>>>,
    /// Active console log tail tasks keyed by "{serverId}:{containerId}".
    /// Storing JoinHandles (not just keys) lets stop_log_streams_for_server abort them.
    /// Uses a std Mutex so spawn_log_stream can register/abort synchronously.
    pub(crate) active_log_streams:
        Arc<std::sync::Mutex<HashMap<String, tokio::task::JoinHandle<()>>>>,
    /// Last emitted byte offsets for container console files: container_id → (stdout, stderr).
    /// Prevents re-broadcasting historical log content when a tail is (re)started — e.g. every
    /// console command used to call spawn_log_stream which reset pos to 0 and re-emitted the
    /// OpenJDK/startup banner into live SSE + ServerLog rows.
    pub(crate) log_stream_offsets: Arc<std::sync::Mutex<HashMap<String, (u64, u64)>>>,
    pub(crate) monitor_tasks: Arc<RwLock<HashMap<String, tokio::task::JoinHandle<()>>>>,
    pub(crate) active_uploads: Arc<RwLock<HashMap<String, BackupUploadSession>>>,
    /// Auto-restart config per server_id, stored when start_server_with_details is called.
    pub(crate) auto_restart_configs: Arc<RwLock<HashMap<String, AutoRestartConfig>>>,
    /// Tracks restart attempt timestamps per server_id.
    pub(crate) restart_trackers: Arc<RwLock<HashMap<String, RestartTracker>>>,
    /// Stores the original start_server message JSON per server_id for auto-restart.
    /// `installScript` is stripped; environment values are kept so restart works.
    pub(crate) start_server_messages: Arc<RwLock<HashMap<String, Value>>>,
    /// Tracks in-flight agent self-update progress for `agent_update_status`.
    pub(crate) agent_update_state: Arc<RwLock<Option<AgentUpdateState>>>,
    /// Maps server_id -> (container_id, primary_port) for health checking.
    pub(crate) server_ports: Arc<RwLock<HashMap<String, (String, u16)>>>,
    /// Tracks per-server health state to avoid duplicate unhealthy/healthy emissions.
    pub(crate) server_health_state: Arc<RwLock<HashMap<String, bool>>>,
    /// Active restore stream child processes keyed by requestId (for pipe relay transfer).
    pub(crate) active_restore_streams: Arc<RwLock<HashMap<String, tokio::process::Child>>>,
    /// Tracks bytes written to each active restore stream to prevent decompression bombs.
    pub(crate) active_restore_bytes_written: Arc<RwLock<HashMap<String, u64>>>,
    /// The requestId of the currently active restore stream (at most one at a time).
    pub(crate) active_restore_request_id: Arc<RwLock<Option<String>>>,
    /// Flow-control gates for outbound backup streams, keyed by requestId.
    /// The backend flips `true` when the target node is buffering and `false`
    /// once it has drained, which pauses/resumes the tar producer without
    /// dropping the transfer.
    pub(crate) backup_flow_gates: Arc<RwLock<HashMap<String, tokio::sync::watch::Sender<bool>>>>,
    /// When set by the backend after an auth failure, the agent should wait this many
    /// seconds before reconnecting (progressive lockout).
    pub(crate) retry_after_seconds: Arc<RwLock<Option<u64>>>,
    /// Deduplication map for error reporting: (component|message_prefix) -> last_sent.
    pub(crate) error_dedup:
        Arc<tokio::sync::Mutex<std::collections::HashMap<String, std::time::Instant>>>,
    /// Errors that occurred before the WS connection was up (e.g. system setup
    /// or storage heal failures). Drained and reported on the next connect.
    pub(crate) pending_startup_errors: Arc<tokio::sync::RwLock<Vec<String>>>,
    /// PID of the ctr events subprocess, for explicit cleanup during shutdown.
    pub(crate) ctr_event_pid: Arc<tokio::sync::Mutex<Option<u32>>>,
    /// Per-attempt installer registrations keyed by server_id. Values encode an
    /// attempt token plus pending state or exact container ID; see server_lifecycle.
    pub(crate) active_installs: Arc<RwLock<HashMap<String, String>>>,
    /// Cancelled attempt ids keyed by server_id. Multiple generations can be
    /// finishing after an immediate reinstall; each must consume only its own
    /// cancellation. Mutated while holding active_installs for atomic transitions.
    pub(crate) cancelled_installs: Arc<RwLock<HashMap<String, HashSet<String>>>>,
    /// Shutdown signal sender — used by restart_agent command to trigger graceful shutdown.
    /// Set after construction via set_shutdown_tx(). Uses RwLock for interior mutability.
    pub(crate) shutdown_tx: Arc<RwLock<Option<broadcast::Sender<()>>>>,
    /// SEC-C-01: agent-generated nonce for the current connection handshake.
    pub(crate) handshake_nonce: Arc<RwLock<String>>,
    /// SEC-C-01: true once node_handshake_response verified the nonce echo + tag.
    pub(crate) handshake_verified: Arc<RwLock<bool>>,
    /// SEC-C-04: seen requestIds LRU (5k) for replay rejection.
    pub(crate) seen_request_ids: Arc<tokio::sync::Mutex<ReplayCache>>,
    /// SEC-H-03: consecutive auth lockout count (capped at MAX_CONSEC_LOCKOUTS).
    pub(crate) consec_lockouts: Arc<RwLock<u32>>,
    /// SEC-H-01: per-server command mutexes across validate->mutate->exec.
    pub(crate) server_locks: Arc<RwLock<HashMap<String, Arc<tokio::sync::Mutex<()>>>>>,
    /// SEC-H-01: global in-flight command semaphore (try_acquire → busy).
    pub(crate) inflight_slots: Arc<Semaphore>,
    /// SEC-H-05: per-connection task set aborted on teardown.
    pub(crate) connection_tasks: Arc<tokio::sync::Mutex<tokio::task::JoinSet<()>>>,
    /// State-mutating operations (power, delete, backup, restore, resize,
    /// update). Agent-lifetime: a WS disconnect must not cancel them mid-way.
    pub(crate) operation_tasks: Arc<tokio::sync::Mutex<tokio::task::JoinSet<()>>>,
}

// LOCK ORDERING (must be respected to prevent deadlocks):
// When acquiring multiple locks simultaneously, always acquire in this order:
//   1. write (WsWrite mutex — outermost, held during message send)
//   2. active_restore_streams
//   3. active_restore_bytes_written  (must be after active_restore_streams)
//   4. active_restore_request_id
//   5. active_uploads
//   6. active_log_streams
//   7. monitor_tasks
//   8. auto_restart_configs
//   9. restart_trackers
//  10. start_server_messages
//  11. agent_update_state
//  12. server_ports
//  13. server_health_state
//  14. retry_after_seconds
//  15. backend_connected (rarely contended, almost always read)
//  16. handshake_verified (read-only gate, after write/backend_connected)
//  17. shutdown_tx (read-only in restart_agent, never held with other locks)
//  18. active_installs
//  19. cancelled_installs (always acquired after active_installs)
//
// Rule: never hold lock N while attempting to acquire lock M where M < N.

impl Clone for WebSocketHandler {
    fn clone(&self) -> Self {
        Self {
            config: self.config.clone(),
            runtime: self.runtime.clone(),
            file_manager: self.file_manager.clone(),
            storage_manager: self.storage_manager.clone(),
            network_manager: self.network_manager.clone(),
            backend_connected: self.backend_connected.clone(),
            write: self.write.clone(),
            active_log_streams: self.active_log_streams.clone(),
            log_stream_offsets: self.log_stream_offsets.clone(),
            monitor_tasks: self.monitor_tasks.clone(),
            active_uploads: self.active_uploads.clone(),
            auto_restart_configs: self.auto_restart_configs.clone(),
            restart_trackers: self.restart_trackers.clone(),
            start_server_messages: self.start_server_messages.clone(),
            agent_update_state: self.agent_update_state.clone(),
            server_ports: self.server_ports.clone(),
            server_health_state: self.server_health_state.clone(),
            active_restore_streams: self.active_restore_streams.clone(),
            active_restore_bytes_written: self.active_restore_bytes_written.clone(),
            active_restore_request_id: self.active_restore_request_id.clone(),
            backup_flow_gates: self.backup_flow_gates.clone(),
            retry_after_seconds: self.retry_after_seconds.clone(),
            error_dedup: self.error_dedup.clone(),
            pending_startup_errors: self.pending_startup_errors.clone(),
            ctr_event_pid: self.ctr_event_pid.clone(),
            active_installs: self.active_installs.clone(),
            cancelled_installs: self.cancelled_installs.clone(),
            shutdown_tx: self.shutdown_tx.clone(),
            handshake_nonce: self.handshake_nonce.clone(),
            handshake_verified: self.handshake_verified.clone(),
            seen_request_ids: self.seen_request_ids.clone(),
            consec_lockouts: self.consec_lockouts.clone(),
            server_locks: self.server_locks.clone(),
            inflight_slots: self.inflight_slots.clone(),
            connection_tasks: self.connection_tasks.clone(),
            operation_tasks: self.operation_tasks.clone(),
        }
    }
}

mod backup;
mod panel_message;
use panel_message::PanelMessageKind;
mod console;
#[cfg(test)]
mod dispatch_contract;
mod monitoring;
mod server_lifecycle;

impl WebSocketHandler {
    pub(crate) fn select_agent_auth_token(&self) -> AgentResult<(&str, &'static str)> {
        let api_key = self.config.server.api_key.trim();
        if api_key.is_empty() {
            return Err(AgentError::ConfigError(
                "server.api_key is required for node authentication".to_string(),
            ));
        }
        Ok((api_key, "api_key"))
    }

    pub fn new(
        config: Arc<AgentConfig>,
        runtime: Arc<ContainerdRuntime>,
        file_manager: Arc<FileManager>,
        storage_manager: Arc<StorageManager>,
        backend_connected: Arc<RwLock<bool>>,
    ) -> Self {
        let network_manager = NetworkManager::new(
            config.containerd.cni_dir.clone(),
            config.agent.config_path.clone(),
        );
        Self {
            config,
            runtime,
            file_manager,
            storage_manager,
            network_manager,
            backend_connected,
            write: Arc::new(RwLock::new(None)),
            active_log_streams: Arc::new(std::sync::Mutex::new(HashMap::new())),
            log_stream_offsets: Arc::new(std::sync::Mutex::new(HashMap::new())),
            monitor_tasks: Arc::new(RwLock::new(HashMap::new())),
            active_uploads: Arc::new(RwLock::new(HashMap::new())),
            auto_restart_configs: Arc::new(RwLock::new(HashMap::new())),
            restart_trackers: Arc::new(RwLock::new(HashMap::new())),
            start_server_messages: Arc::new(RwLock::new(HashMap::new())),
            agent_update_state: Arc::new(RwLock::new(None)),
            server_ports: Arc::new(RwLock::new(HashMap::new())),
            server_health_state: Arc::new(RwLock::new(HashMap::new())),
            active_restore_streams: Arc::new(RwLock::new(HashMap::new())),
            active_restore_bytes_written: Arc::new(RwLock::new(HashMap::new())),
            active_restore_request_id: Arc::new(RwLock::new(None)),
            backup_flow_gates: Arc::new(RwLock::new(HashMap::new())),
            retry_after_seconds: Arc::new(RwLock::new(None)),
            error_dedup: Arc::new(tokio::sync::Mutex::new(std::collections::HashMap::new())),
            pending_startup_errors: Arc::new(RwLock::new(Vec::new())),
            ctr_event_pid: Arc::new(tokio::sync::Mutex::new(None)),
            active_installs: Arc::new(RwLock::new(HashMap::new())),
            cancelled_installs: Arc::new(RwLock::new(HashMap::new())),
            shutdown_tx: Arc::new(RwLock::new(None)),
            handshake_nonce: Arc::new(RwLock::new(String::new())),
            handshake_verified: Arc::new(RwLock::new(false)),
            seen_request_ids: Arc::new(tokio::sync::Mutex::new(ReplayCache::new())),
            consec_lockouts: Arc::new(RwLock::new(0)),
            server_locks: Arc::new(RwLock::new(HashMap::new())),
            inflight_slots: Arc::new(Semaphore::new(MAX_INFLIGHT_COMMANDS)),
            connection_tasks: Arc::new(tokio::sync::Mutex::new(tokio::task::JoinSet::new())),
            operation_tasks: Arc::new(tokio::sync::Mutex::new(tokio::task::JoinSet::new())),
        }
    }

    /// Spawn a state-mutating operation that must survive WS reconnects.
    /// Finished tasks are reaped here so the set does not grow unbounded.
    pub(crate) async fn spawn_operation<F>(&self, task: F)
    where
        F: std::future::Future<Output = ()> + Send + 'static,
    {
        let mut set = self.operation_tasks.lock().await;
        while set.try_join_next().is_some() {}
        set.spawn(task);
    }

    /// Per-server lock keyed by the message's `serverId` (or `serverUuid`).
    pub(crate) async fn server_lock_for_msg(&self, msg: &Value) -> Arc<tokio::sync::Mutex<()>> {
        let id = msg
            .get("serverId")
            .or_else(|| msg.get("serverUuid"))
            .and_then(|v| v.as_str())
            .unwrap_or("");
        self.server_lock(id).await
    }

    /// SEC-H-01: per-server mutex covering validate->mutate->exec.
    pub(crate) async fn server_lock(&self, server_id: &str) -> Arc<tokio::sync::Mutex<()>> {
        let mut guards = self.server_locks.write().await;
        guards
            .entry(server_id.to_string())
            .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(())))
            .clone()
    }

    /// Inject the shutdown signal sender from the main agent runtime.
    /// Called after construction so the handler can trigger a graceful
    /// restart via the restart_agent WS command.
    pub async fn set_shutdown_tx(&self, tx: broadcast::Sender<()>) {
        let mut guard = self.shutdown_tx.write().await;
        *guard = Some(tx);
    }

    pub(crate) async fn set_backend_connected(&self, connected: bool) {
        let mut status = self.backend_connected.write().await;
        *status = connected;
    }

    fn apply_panel_upload_limit(&self, msg: &Value) {
        let Some(bytes) = msg.get("maxUploadBytes").and_then(|v| v.as_u64()) else {
            return;
        };
        match clamp_panel_upload_limit(bytes) {
            Some(capped) => self.file_manager.set_max_file_size(capped),
            None => warn!(
                "Rejecting panel maxUploadBytes={} (0 or above {} operator cap); keeping previous limit",
                bytes, OPERATOR_MAX_UPLOAD_BYTES
            ),
        }
    }

    pub async fn report_error(
        &self,
        level: ErrorLevel,
        component: &str,
        message: &str,
        stack: Option<&str>,
        metadata: Option<serde_json::Value>,
    ) {
        // Dedup: suppress duplicate reports within the window
        {
            let mut dedup = self.error_dedup.lock().await;
            // SECURITY/robustness: slice on CHAR boundaries — byte slicing can
            // land inside a multi-byte UTF-8 sequence (container-controlled
            // error text) and panic the reporting task.
            let truncated: String = message.chars().take(200).collect();
            let key = format!("{}|{}", component, truncated);
            let now = std::time::Instant::now();
            if let Some(last) = dedup.get(&key)
                && now.duration_since(*last) < std::time::Duration::from_secs(DEDUP_WINDOW_SECS)
            {
                return; // Duplicate suppressed
            }
            dedup.insert(key, now);
        }

        // Build the message payload. SEC-7: redact secrets + cap metadata;
        // never log substituted bodies (hashes/lengths only at call sites).
        let metadata = metadata.map(crate::error_reporter::redact_secrets);
        let payload = serde_json::json!({
            "type": "agent_error_report",
            "nodeId": self.config.server.node_id,
            "level": level.as_str(),
            "component": component,
            "message": crate::errors::sanitize_error_for_panel(message),
            "stack": stack.map(crate::errors::sanitize_error_for_panel),
            "metadata": metadata,
            "timestamp": crate::clock::now_millis(),
        });

        // Send via WebSocket; persist for replay if the socket is down so the
        // panel eventually sees errors that happened mid-disconnect.
        if let Err(e) = self
            .send_or_buffer_event(payload.to_string().as_str())
            .await
        {
            warn!("Failed to deliver or buffer error report: {}", e);
        }
    }

    /// Queue an error that happened before the WS connection existed (startup
    /// phase: system setup, storage heal, ...). Delivered to the panel's System
    /// Errors page on the next successful connect via flush_startup_errors.
    pub async fn queue_startup_error(&self, message: String) {
        self.pending_startup_errors.write().await.push(message);
    }

    /// Drain pending startup errors and report them. Called right after the
    /// handshake succeeds (and buffered-event replay), so pre-connection
    /// failures are visible on the panel's System Errors page.
    async fn flush_startup_errors(&self) {
        let drained: Vec<String> = std::mem::take(&mut *self.pending_startup_errors.write().await);
        for message in drained {
            self.report_error(ErrorLevel::Error, "agent:startup", &message, None, None)
                .await;
        }
    }

    /// Snapshot the WebSocket write half only when the connection is both
    /// handshake-verified and marked connected. Everything that streams state,
    /// console output or buffered events to the peer goes through this gate,
    /// so a peer that has not proven possession of the node API key never
    /// receives agent data.
    pub(crate) async fn verified_writer(&self) -> Option<Arc<tokio::sync::Mutex<WsWrite>>> {
        let writer = { self.write.read().await.clone() }?;
        let verified = *self.handshake_verified.read().await;
        let connected = *self.backend_connected.read().await;
        if verified && connected {
            Some(writer)
        } else {
            None
        }
    }

    /// Send a control-plane message on the current socket, or — when the socket
    /// is down or the send fails — persist it to disk for replay after the next
    /// reconnect. Used for error reports and critical state updates.
    pub(crate) async fn send_or_buffer_event(&self, payload_text: &str) -> AgentResult<()> {
        let writer = self.verified_writer().await;
        if let Some(ws) = writer {
            match send_ws_with_timeout(&ws, Message::Text(payload_text.to_string().into())).await {
                Ok(()) => return Ok(()),
                Err(e) => {
                    warn!("WS send failed ({}); buffering event for replay", e);
                }
            }
        }
        if let Err(e) = self
            .storage_manager
            .append_buffered_event(payload_text)
            .await
        {
            warn!("Failed to buffer event for replay: {}", e);
        }
        Ok(())
    }

    /// Replay control-plane events buffered while disconnected, then clear the
    /// buffer. Mirrors flush_buffered_metrics; called right after connecting.
    pub(crate) async fn flush_buffered_events(
        &self,
        write: Arc<tokio::sync::Mutex<WsWrite>>,
    ) -> AgentResult<()> {
        let events = match self.storage_manager.read_buffered_events().await {
            Ok(v) => v,
            Err(e) => {
                warn!("Failed to read buffered events: {}", e);
                return Ok(());
            }
        };

        if events.is_empty() {
            return Ok(());
        }

        // Cap the replay: drop the oldest entries beyond MAX_EVENT_REPLAY.
        let skip = events.len().saturating_sub(MAX_EVENT_REPLAY);
        if skip > 0 {
            warn!(
                "Dropping {} stale buffered events beyond replay cap of {}",
                skip, MAX_EVENT_REPLAY
            );
        }
        info!("Flushing {} buffered events", events.len() - skip);

        let unsent: &[Value] = &events[skip..];
        for (idx, event) in unsent.iter().enumerate() {
            let payload_text = match serde_json::to_string(event) {
                Ok(s) => s,
                Err(_) => continue,
            };
            let mut w = write.lock().await;
            let send =
                tokio::time::timeout(WS_SEND_TIMEOUT, w.send(Message::Text(payload_text.into())))
                    .await;
            match send {
                Ok(Ok(())) => {}
                Ok(Err(_)) | Err(_) => {
                    warn!("Failed to send buffered event batch; re-buffering remainder");
                    // Re-append everything from this event onward.
                    for e in &unsent[idx..] {
                        let _ = self
                            .storage_manager
                            .append_buffered_event(&e.to_string())
                            .await;
                    }
                    return Ok(());
                }
            }
        }

        // All events sent successfully - clear buffer
        if let Err(e) = self.storage_manager.clear_buffered_events().await {
            warn!("Failed to clear buffered events: {}", e);
        }

        Ok(())
    }

    pub(crate) async fn flush_buffered_metrics(
        &self,
        write: Arc<tokio::sync::Mutex<WsWrite>>,
    ) -> AgentResult<()> {
        // Hold the storage lock for the whole replay. This prevents an append
        // from racing the final clear (or a size-triggered rotation) and
        // losing a metric acknowledged by the panel.
        let _buffer_lock = self.storage_manager.lock_buffer().await;
        let Some(mut reader) = (match self.storage_manager.open_buffered_metrics().await {
            Ok(reader) => reader,
            Err(e) => {
                warn!("Failed to read buffered metrics: {}", e);
                return Ok(());
            }
        }) else {
            return Ok(());
        };

        const BATCH_SIZE: usize = 500;
        let mut chunk = Vec::with_capacity(BATCH_SIZE);
        let mut sent_any = false;
        loop {
            let mut line = String::new();
            match reader.read_line(&mut line).await {
                Ok(0) => break,
                Ok(_) => {}
                Err(e) => {
                    warn!("Failed to read buffered metric line: {}", e);
                    return Ok(());
                }
            }
            if line.trim().is_empty() {
                continue;
            }
            match serde_json::from_str::<Value>(&line) {
                Ok(value) => chunk.push(value),
                Err(e) => warn!("Skipping invalid buffered metric line: {}", e),
            }
            if chunk.len() < BATCH_SIZE {
                continue;
            }

            if !Self::send_buffered_metric_chunk(&write, &chunk).await {
                return Ok(());
            }
            sent_any = true;
            chunk.clear();
        }
        if !chunk.is_empty() {
            if !Self::send_buffered_metric_chunk(&write, &chunk).await {
                return Ok(());
            }
            sent_any = true;
        }

        if sent_any {
            info!("Flushed buffered metrics");
        } else {
            return Ok(());
        }

        // All batches sent successfully - clear buffer while the same lock is
        // still held, so new appends cannot be removed by this acknowledgement.
        if let Err(e) = self.storage_manager.clear_buffered_metrics_locked().await {
            warn!("Failed to clear buffered metrics: {}", e);
        }
        Ok(())
    }

    fn flatten_buffered_metric_chunk(chunk: &[Value]) -> Vec<Value> {
        // Buffered periodic reports are already batches. Flatten them into one
        // list of samples: the panel expects metrics to contain entries, not
        // nested resource_stats_batch envelopes.
        let mut flattened = Vec::new();
        for value in chunk {
            let entries = value.get("metrics").and_then(Value::as_array);
            if value.get("type").and_then(|t| t.as_str()) == Some("resource_stats_batch") {
                flattened.extend(
                    entries
                        .iter()
                        .flat_map(|values| values.iter())
                        .filter(|metric| metric.is_object())
                        .cloned(),
                );
            } else if value.is_object() {
                flattened.push(value.clone());
            } else {
                warn!("Skipping buffered metric record that is not an object");
            }
        }
        flattened
    }

    fn buffered_metric_payloads(chunk: &[Value]) -> Vec<Value> {
        let metrics = Self::flatten_buffered_metric_chunk(chunk);
        // A source batch may contain several entries: its line count is not
        // its sample count. Keep each payload within the panel's 500 cap.
        metrics
            .chunks(500)
            .map(|chunk| {
                json!({
                    "type": "resource_stats_batch",
                    "metrics": chunk,
                    "timestamp": chunk
                        .last()
                        .and_then(|metric| metric.get("timestamp").and_then(Value::as_i64)),
                })
            })
            .collect()
    }

    async fn send_buffered_metric_chunk(
        write: &Arc<tokio::sync::Mutex<WsWrite>>,
        chunk: &[Value],
    ) -> bool {
        for payload in Self::buffered_metric_payloads(chunk) {
            let payload_text = match serde_json::to_string(&payload) {
                Ok(text) => text,
                Err(e) => {
                    warn!("Failed to serialize metrics: {}", e);
                    return true;
                }
            };
            let send_result = {
                let mut w = write.lock().await;
                tokio::time::timeout(WS_SEND_TIMEOUT, w.send(Message::Text(payload_text.into())))
                    .await
            };
            match send_result {
                Ok(Ok(())) => {}
                Ok(Err(e)) => {
                    warn!("Failed to send buffered metrics batch: {}", e);
                    return false;
                }
                Err(_) => {
                    warn!("Timed out sending buffered metrics batch; will retry on next connect");
                    return false;
                }
            }
        }
        true
    }

    pub async fn connect_and_listen(&self) -> AgentResult<()> {
        // Publish the outbound-event channel so the SFTP server (which has no
        // handler reference) can report file changes. Shares the same write
        // slot and storage manager, so it follows this connection's lifecycle
        // without a second queue.
        install_outbound_event_channel(
            self.write.clone(),
            self.storage_manager.clone(),
            self.backend_connected.clone(),
        );

        // Spawn periodic log rotation task (every 5 minutes)
        {
            let runtime = self.runtime.clone();
            let console_log_dir = self.config.server.console_log_dir.clone();
            tokio::spawn(async move {
                loop {
                    tokio::time::sleep(Duration::from_secs(300)).await;
                    // Rotate logs for all running containers
                    if let Ok(containers) = runtime.list_containers().await {
                        for c in &containers {
                            rotate_logs(&console_log_dir, &c.id).await;
                        }
                    }
                }
            });
        }

        // Network reconnect backoff: 5s → 10s → 20s → 40s → 60s (capped) + jitter.
        // Auth lockout `retry_after_seconds` always takes precedence when set.
        let mut network_backoff_secs: u64 = 5;
        // Upper bound on how long a connection attempt may take to reach an
        // ESTABLISHED session. Once the session loop is live the attempt is
        // legitimately long-lived, so the abort guard below must never fire
        // again for that task — healthy sessions run for hours. Without this
        // distinction a naive timeout self-disconnects every healthy agent
        // exactly once per window (observed in production testing).
        const SETUP_TIMEOUT: Duration = Duration::from_secs(120);
        let session_established = Arc::new(std::sync::atomic::AtomicBool::new(false));
        loop {
            let this = self.clone();
            let established = session_established.clone();
            established.store(false, std::sync::atomic::Ordering::SeqCst);
            let attempt =
                tokio::spawn(async move { this.establish_connection(&established).await });
            tokio::pin!(attempt);

            let outcome = tokio::time::timeout(SETUP_TIMEOUT, async {
                (&mut attempt)
                    .await
                    .map(|r| r.unwrap_or_else(|e| info!("connection task panicked: {e}")))
            })
            .await;

            match outcome {
                Ok(Ok(())) => {
                    // Session ran and closed cleanly (read loop ended).
                    info!("WebSocket connection closed");
                    // Clean disconnect after a successful session — reset backoff.
                    network_backoff_secs = 5;
                }
                Ok(Err(e)) => {
                    error!("Connection error: {}", e);
                    // Report connection errors to the backend (best effort, will send when reconnected)
                    self.report_error(
                        ErrorLevel::Error,
                        "agent:connection",
                        &format!("{}", e),
                        None,
                        None,
                    )
                    .await;
                }
                Err(_) => {
                    if !session_established.load(std::sync::atomic::Ordering::SeqCst) {
                        // Setup never finished: the future is wedged (hung await in
                        // handshake/restore/flush paths or in teardown of the prior
                        // socket). Aborting the task cancels it at its await point,
                        // releasing any held locks — unlike a plain timeout() which
                        // abandons but keeps the zombie running.
                        error!(
                            "Connection setup exceeded {}s — aborting wedged task and reconnecting",
                            SETUP_TIMEOUT.as_secs()
                        );
                        attempt.abort();
                        let _ = (&mut attempt).await; // observe cancellation
                        let mut guard = self.write.write().await;
                        *guard = None;
                    }
                    // else: session WAS established and simply outlived the
                    // window; `attempt` has already completed via select arm? No —
                    // this branch means timeout fired while task still running.
                    // Healthy long sessions fall into the inner async block only
                    // when the task COMPLETES; timeout(SETUP_TIMEOUT) fires even
                    // mid-session. Guarded here so we just keep waiting instead.
                    else {
                        // Healthy session still running: resume waiting without
                        // re-entering dial/backoff.
                        match attempt.await {
                            Ok(Ok(())) => {
                                info!("WebSocket connection closed");
                                network_backoff_secs = 5;
                            }
                            Ok(Err(e)) => {
                                error!("Connection error: {}", e);
                                self.report_error(
                                    ErrorLevel::Error,
                                    "agent:connection",
                                    &format!("{}", e),
                                    None,
                                    None,
                                )
                                .await;
                            }
                            Err(join_err) => {
                                error!("Connection task join error: {}", join_err);
                            }
                        }
                    }
                }
            }

            self.set_backend_connected(false).await;
            let auth_lockout = {
                let mut ra = self.retry_after_seconds.write().await;
                ra.take()
            };
            let retry_secs = if let Some(lockout) = auth_lockout {
                if lockout > 5 {
                    info!("Auth lockout: waiting {}s before reconnecting", lockout);
                }
                // After lockout, keep network backoff from growing unbounded next time.
                network_backoff_secs = 5;
                lockout
            } else {
                // ±20% jitter so many agents don't reconnect in lockstep.
                let jitter_span = (network_backoff_secs / 5).max(1);
                let raw = rand::random::<u64>() % (jitter_span * 2 + 1);
                let with_jitter = if raw >= jitter_span {
                    network_backoff_secs.saturating_add(raw - jitter_span)
                } else {
                    network_backoff_secs.saturating_sub(jitter_span - raw)
                }
                .max(1);
                info!(
                    "Reconnecting in {}s (backoff base {}s)",
                    with_jitter, network_backoff_secs
                );
                // Double for next failure, cap at 60s.
                network_backoff_secs = (network_backoff_secs.saturating_mul(2)).min(60);
                with_jitter
            };
            tokio::time::sleep(Duration::from_secs(retry_secs)).await;
        }
    }

    /// Test-only entry point to one connection attempt (no reconnect loop).
    #[doc(hidden)]
    pub async fn establish_connection_for_test(&self) -> AgentResult<()> {
        let established = std::sync::atomic::AtomicBool::new(false);
        self.establish_connection(&established).await
    }

    /// Best-effort clean WebSocket close before process exit / task abort.
    pub async fn graceful_ws_close(&self) {
        self.set_backend_connected(false).await;
        let writer = {
            let mut guard = self.write.write().await;
            guard.take()
        };
        let Some(ws) = writer else {
            return;
        };
        let close_result = tokio::time::timeout(Duration::from_secs(2), async {
            let mut w = ws.lock().await;
            // Prefer a protocol Close frame; fall back to plain sink close.
            if let Err(e) = w.send(Message::Close(None)).await {
                debug!("WS Close frame failed during shutdown: {}", e);
            }
            if let Err(e) = w.close().await {
                debug!("WS sink close failed during shutdown: {}", e);
            }
        })
        .await;
        if close_result.is_err() {
            warn!("Timed out waiting for WebSocket close during shutdown");
        }
    }

    async fn establish_connection(
        &self,
        session_established: &std::sync::atomic::AtomicBool,
    ) -> AgentResult<()> {
        self.set_backend_connected(false).await;
        // Not yet established: any hang before the session loop begins is
        // abortable by the outer setup guard.
        session_established.store(false, std::sync::atomic::Ordering::SeqCst);

        let (auth_token, token_type) = self.select_agent_auth_token()?;

        // Enforce secure transport for non-local backends.
        let mut parsed_url = Url::parse(&self.config.server.backend_url)
            .map_err(|e| AgentError::ConfigError(format!("Invalid server.backend_url: {}", e)))?;
        match parsed_url.scheme() {
            "wss" => {}
            "ws" => {
                // Check if ws:// is explicitly allowed via opt-in env var.
                // Fix for UF-10: ws:// is blocked for public hosts unless the
                // operator sets CATALYST_ALLOW_INSECURE_WS=1. Loopback and
                // RFC1918 private LAN targets (10/8, 172.16/12, 192.168/16)
                // are allowed so agents can reach a panel on the local network.
                let allow_insecure = std::env::var("CATALYST_ALLOW_INSECURE_WS")
                    .map(|s| s == "1")
                    .unwrap_or(false);
                if !allow_insecure {
                    let host = parsed_url.host_str().unwrap_or("");
                    if !crate::net_utils::is_allowed_insecure_ws_host(host) {
                        return Err(AgentError::ConfigError(
                            "Insecure ws:// is not allowed for public addresses. \
                             Use wss://, a private LAN / loopback IP, or set \
                             CATALYST_ALLOW_INSECURE_WS=1 to override."
                                .to_string(),
                        ));
                    }
                    warn!(
                        "Using insecure WebSocket connection (ws://) — allowed for loopback/private LAN"
                    );
                } else {
                    warn!(
                        "Using insecure WebSocket connection (ws://) — CATALYST_ALLOW_INSECURE_WS=1 is set"
                    );
                }
            }
            other => {
                return Err(AgentError::ConfigError(format!(
                    "Invalid backend_url scheme '{}': expected ws:// or wss://",
                    other
                )));
            }
        }

        // Put non-sensitive identity data in the URL; send secrets in the handshake message.
        parsed_url
            .query_pairs_mut()
            .append_pair("nodeId", &self.config.server.node_id);
        let ws_url = parsed_url;

        info!(
            "Connecting to backend: {}?nodeId={}",
            self.config.server.backend_url, self.config.server.node_id
        );
        info!("Using {} auth token for agent connection", token_type);

        // Issue #455: the handshake below carries the reusable node API key, and
        // over cleartext `ws://` it is readable by anyone on the network path.
        // The transport policy (loopback/RFC1918 allowed, public needs the
        // CATALYST_ALLOW_INSECURE_WS=1 override) is deliberate and unchanged;
        // this makes the exposure visible in the journal and names the peer.
        let allow_insecure_override = std::env::var("CATALYST_ALLOW_INSECURE_WS")
            .map(|s| s == "1")
            .unwrap_or(false);
        if let Some((is_error, message)) =
            insecure_transport_warning(&self.config.server.backend_url, allow_insecure_override)
        {
            if is_error {
                error!("{}", message);
            } else {
                warn!("{}", message);
            }
        }

        let ws_config = WebSocketConfig::default()
            .max_frame_size(Some(4 * 1024 * 1024))
            .max_message_size(Some(8 * 1024 * 1024));
        let (ws_stream, _) = tokio::time::timeout(
            WS_CONNECT_TIMEOUT,
            connect_async_with_config(ws_url.as_str(), Some(ws_config), false),
        )
        .await
        .map_err(|_| {
            AgentError::NetworkError(format!(
                "WebSocket connect timed out after {}s",
                WS_CONNECT_TIMEOUT.as_secs()
            ))
        })?
        .map_err(|e| AgentError::NetworkError(format!("Failed to connect: {}", e)))?;

        info!("WebSocket connected to backend");

        let (write, mut read) = ws_stream.split();
        let write = Arc::new(tokio::sync::Mutex::new(write));
        {
            let mut guard = self.write.write().await;
            *guard = Some(write.clone());
        }

        // Send handshake (SEC-C-01: agent-generated nonce; panel must echo
        // it with an HMAC tag over (nonce, nodeId) keyed by the api_key).
        // The frame is built by `build_handshake_frame`; see its docs for why
        // the reusable node key is still part of it (issue #455).
        let nonce = generate_handshake_nonce();
        *self.handshake_nonce.write().await = nonce.clone();
        *self.handshake_verified.write().await = false;
        let handshake = build_handshake_frame(
            auth_token,
            &self.config.server.node_id,
            token_type,
            env!("CARGO_PKG_VERSION"),
            &nonce,
        );

        if let Err(e) =
            send_ws_with_timeout(&write, Message::Text(handshake.to_string().into())).await
        {
            let mut guard = self.write.write().await;
            *guard = None;
            return Err(e);
        }

        info!("Handshake sent");

        // SEC-C-01: wait for the panel to prove possession of the node API key
        // (nonce echo + tag) before doing anything connection-scoped. A failure
        // is fatal to this socket: close it and let the reconnect loop back
        // off. Previously the error was swallowed by the read loop and the
        // agent streamed console/state/buffered events to the unverified peer.
        if let Err(e) = self.await_handshake(&mut read, &write).await {
            warn!(
                "Handshake failed ({}); closing connection and reconnecting",
                e
            );
            *self.handshake_verified.write().await = false;
            self.set_backend_connected(false).await;
            let _ = tokio::time::timeout(WS_SEND_TIMEOUT, {
                let ws = write.clone();
                async move {
                    let mut w = ws.lock().await;
                    let _ = w.send(Message::Close(None)).await;
                    let _ = w.close().await;
                }
            })
            .await;
            {
                let mut guard = self.write.write().await;
                *guard = None;
            }
            return Err(e);
        }

        // Restore console writers for any running containers
        // This is critical after reconnection to prevent console soft-lock
        if let Err(e) = self.runtime.restore_console_writers().await {
            warn!("Failed to restore console writers: {}", e);
        }

        // Restart console log streams for running containers.
        // After an agent reboot, the previous log streaming tasks are gone but
        // containers may still be running and writing to stdout/stderr files.
        self.restart_console_streams().await;

        // Replay error reports / critical state updates buffered while offline.
        // Must run BEFORE the live reconcile so stale buffered
        // server_state_updates cannot land on top of the fresh sync below.
        if let Err(e) = self.flush_buffered_events(write.clone()).await {
            warn!("Failed to flush buffered events: {}", e);
        }

        // Reconcile server states to prevent drift after reconnection
        if let Err(e) = self.reconcile_server_states().await {
            warn!("Failed to reconcile server states: {}", e);
        }

        // Flush any buffered metrics now that we're connected
        if let Err(e) = self.flush_buffered_metrics(write.clone()).await {
            warn!("Failed to flush buffered metrics: {}", e);
        }

        // Report errors that happened before the connection was up (startup
        // failures, etc.) — now that delivery is possible.
        self.flush_startup_errors().await;

        // Connection-scoped background tasks. Abort on disconnect to avoid accumulation.
        // SEC-H-05: tracked in the handler JoinSet so teardown aborts them.
        self.connection_tasks.lock().await.abort_all();
        while self.connection_tasks.lock().await.try_join_next().is_some() {}
        let mut connection_tasks: Vec<tokio::task::JoinHandle<()>> = Vec::new();

        // JSON heartbeat keeps the panel's lastHeartbeat fresh. WS Ping forces a
        // Pong so a half-open TCP (NAT drop, silent panel restart) is detected
        // by the read-idle timeout below — without that, systemd still shows
        // the agent "active" while the node is offline until a manual restart.
        let write_clone = write.clone();
        connection_tasks.push(tokio::spawn(async move {
            let mut interval = tokio::time::interval(WS_HEARTBEAT_INTERVAL);
            interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            loop {
                interval.tick().await;
                debug!("Sending heartbeat");
                let heartbeat = json!({
                    "type": "heartbeat"
                });
                let mut w = write_clone.lock().await;
                let send = tokio::time::timeout(WS_SEND_TIMEOUT, async {
                    w.send(Message::Text(heartbeat.to_string().into())).await?;
                    w.send(Message::Ping(Vec::new().into())).await?;
                    Ok::<(), tokio_tungstenite::tungstenite::Error>(())
                })
                .await;
                match send {
                    Ok(Ok(())) => {}
                    Ok(Err(e)) => {
                        warn!("Heartbeat send failed ({}); closing socket to reconnect", e);
                        let _ = tokio::time::timeout(WS_SEND_TIMEOUT, w.close()).await;
                        break;
                    }
                    Err(_) => {
                        warn!(
                            "Heartbeat send timed out after {}s; closing socket to reconnect",
                            WS_SEND_TIMEOUT.as_secs()
                        );
                        let _ = tokio::time::timeout(WS_SEND_TIMEOUT, w.close()).await;
                        break;
                    }
                }
            }
        }));

        // Start periodic state reconciliation task (every 30 seconds)
        // This catches any status drift that may occur.  When the event monitor
        // is working, reconciliation is a safety net.  When events are broken,
        // this becomes the primary state-sync mechanism.
        let handler_clone = self.clone();
        connection_tasks.push(tokio::spawn(async move {
            let mut interval = tokio::time::interval(Duration::from_secs(30));
            interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            loop {
                interval.tick().await;
                debug!("Running periodic state reconciliation");
                if let Err(e) = handler_clone.reconcile_server_states().await {
                    warn!("Periodic reconciliation failed: {}", e);
                }
            }
        }));

        // Start global event monitor for instant state syncing
        // This provides real-time state updates with zero polling
        let handler_clone = self.clone();
        connection_tasks.push(tokio::spawn(async move {
            if let Err(e) = handler_clone.monitor_global_events().await {
                error!("Global event monitor failed: {}", e);
                handler_clone
                    .report_error(
                        ErrorLevel::Error,
                        "agent:event_monitor",
                        &format!("{}", e),
                        None,
                        None,
                    )
                    .await;
            }
        }));

        // Garbage-collect stale backup upload sessions to avoid disk/fd leaks on partial uploads.
        let handler_clone = self.clone();
        connection_tasks.push(tokio::spawn(async move {
            let mut interval = tokio::time::interval(Duration::from_secs(60));
            interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            loop {
                interval.tick().await;
                handler_clone.cleanup_stale_uploads().await;
            }
        }));

        // Start TCP health checker for running game servers
        let handler_clone = self.clone();
        connection_tasks.push(tokio::spawn(async move {
            handler_clone.spawn_health_checker().await;
        }));

        // Setup complete: the session is now long-lived and legitimate. The
        // outer setup guard must never abort this task from here on — it only
        // bounds the dial/handshake/restore phase above.
        session_established.store(true, std::sync::atomic::Ordering::SeqCst);

        let mut fatal_error: Option<AgentError> = None;

        // Listen for messages. A half-open TCP never yields here, so bound the
        // wait: no inbound frame (text/binary/pong/ping/close) → reconnect.
        loop {
            let msg = match tokio::time::timeout(WS_READ_IDLE_TIMEOUT, read.next()).await {
                Ok(Some(msg)) => msg,
                Ok(None) => {
                    info!("WebSocket stream ended");
                    break;
                }
                Err(_) => {
                    warn!(
                        "No WebSocket traffic for {}s (half-open socket?); reconnecting",
                        WS_READ_IDLE_TIMEOUT.as_secs()
                    );
                    let _ = send_ws_with_timeout(&write, Message::Close(None)).await;
                    break;
                }
            };
            match msg {
                Ok(Message::Text(text)) => {
                    match self.handle_message(&text, &write).await {
                        Ok(()) => {}
                        Err(e @ AgentError::SecurityViolation(_)) => {
                            // A security violation (e.g. a failed/duplicate
                            // handshake or pre-auth frame) closes the socket so
                            // connect_and_listen reconnects instead of holding
                            // the unverified connection open.
                            warn!("Security violation ({}); closing connection", e);
                            let _ = send_ws_with_timeout(&write, Message::Close(None)).await;
                            fatal_error = Some(e);
                            break;
                        }
                        Err(e) => {
                            error!("Error handling message: {}", e);
                            self.report_error(
                                ErrorLevel::Error,
                                "agent:message_handler",
                                &format!("{}", e),
                                None,
                                None,
                            )
                            .await;
                        }
                    }
                }
                Ok(Message::Binary(data)) => {
                    // Binary frames are used for two purposes:
                    // 1. Pipe relay: raw tar data routed per-requestId (the map
                    //    is the only routing source — no singleton id).
                    // 2. Upload backup chunks:
                    //    - v2 length-prefixed: [u16 BE idLen][id UTF-8][payload]
                    //    - legacy: fixed 16-byte zero-padded requestId prefix + payload
                    let restore_ids: Vec<String> = {
                        self.active_restore_streams
                            .read()
                            .await
                            .keys()
                            .cloned()
                            .collect()
                    };
                    let mut routed = false;
                    for restore_id in restore_ids {
                        match self.write_restore_stream_chunk(&restore_id, &data).await {
                            Ok(()) => {
                                routed = true;
                                break;
                            }
                            Err(AgentError::InvalidRequest(ref msg))
                                if msg == "No active restore stream" =>
                            {
                                continue;
                            }
                            Err(e) => {
                                error!("Error writing restore stream chunk: {}", e);
                                self.report_error(
                                    ErrorLevel::Error,
                                    "agent:restore_stream",
                                    &format!("{}", e),
                                    None,
                                    None,
                                )
                                .await;
                                routed = true;
                                break;
                            }
                        }
                    }
                    if !routed
                        && let Some((header, payload)) = backup::parse_backup_binary_frame(&data)
                    {
                        // Sessions are keyed by full requestId from upload_backup_start.
                        // Length-prefixed frames carry the full id; legacy 16-byte
                        // frames only carry a prefix — resolve either form.
                        let request_id = {
                            let uploads = self.active_uploads.read().await;
                            backup::resolve_backup_upload_request_id(
                                &header,
                                uploads.keys().map(|k| k.as_str()),
                            )
                        };
                        if let Err(e) = self
                            .handle_upload_backup_chunk_binary(&request_id, payload)
                            .await
                        {
                            error!("Error handling binary backup chunk: {}", e);
                            self.report_error(
                                ErrorLevel::Error,
                                "agent:backup_upload",
                                &format!("{}", e),
                                None,
                                None,
                            )
                            .await;
                        }
                    }
                }
                Ok(Message::Close(_)) => {
                    info!("Backend closed connection");
                    break;
                }
                Ok(Message::Ping(payload)) => {
                    if let Err(e) = send_ws_with_timeout(&write, Message::Pong(payload)).await {
                        warn!("Failed to reply to WebSocket ping: {}", e);
                        break;
                    }
                }
                Ok(Message::Pong(_)) => {
                    debug!("WebSocket pong");
                }
                Err(e) => {
                    error!("WebSocket error: {}", e);
                    self.report_error(
                        ErrorLevel::Error,
                        "agent:websocket",
                        &format!("{}", e),
                        None,
                        None,
                    )
                    .await;
                    break;
                }
                _ => {}
            }
        }

        for task in connection_tasks {
            task.abort();
        }
        // SEC-H-05: abort tracked per-message tasks too.
        {
            let mut js = self.connection_tasks.lock().await;
            js.abort_all();
        }

        // Teardown, bounded: every hang we have observed in production testing
        // lives in this section (a lock or child-reap that never resolves). A
        // plain await here can stall the retry loop forever; wrapping the whole
        // phase guarantees the next dial happens.
        const TEARDOWN_TIMEOUT: Duration = Duration::from_secs(20);
        let teardown = async {
            // Kill ctr events subprocess explicitly — task abort may not drop
            // the CtrChildGuard before the process exits. Also reap the zombie:
            // the guard's Drop only sends SIGKILL.
            if let Some(ctr_pid) = *self.ctr_event_pid.lock().await {
                let _ = kill(Pid::from_raw(ctr_pid as i32), Signal::SIGKILL);
                *self.ctr_event_pid.lock().await = None;
                let _ = tokio::task::spawn_blocking(move || {
                    let _ = nix::sys::wait::waitpid(Pid::from_raw(ctr_pid as i32), None);
                })
                .await;
            }

            // Drop any in-progress uploads on disconnect to avoid stale sessions accumulating across
            // reconnects and to release file descriptors.
            self.cleanup_all_uploads().await;

            // Kill any active restore streams on disconnect, and reap zombie processes.
            // Lock ordering: active_restore_streams before active_restore_bytes_written.
            {
                let mut streams = self.active_restore_streams.write().await;
                for (rid, mut child) in streams.drain() {
                    child.stdin.take(); // close stdin
                    let _ = child.kill().await;
                    // Always reap the zombie process, even if kill() failed
                    // (e.g., process already exited — ESRCH on Unix).
                    match child.wait().await {
                        Ok(status) => {
                            debug!("Orphaned restore stream {} exited with: {}", rid, status);
                        }
                        Err(e) => {
                            warn!("Failed to wait for orphaned restore stream {}: {}", rid, e);
                        }
                    }
                    warn!("Cleaned up orphaned restore stream {}", rid);
                }
            }
            // Clean up restore byte counters
            self.active_restore_bytes_written.write().await.clear();
        };
        if tokio::time::timeout(TEARDOWN_TIMEOUT, teardown)
            .await
            .is_err()
        {
            error!(
                "Connection teardown exceeded {}s — skipping remainder to force reconnect",
                TEARDOWN_TIMEOUT.as_secs()
            );
        }

        {
            let mut guard = self.write.write().await;
            *guard = None;
        }

        if let Some(e) = fatal_error {
            return Err(e);
        }
        Ok(())
    }

    /// Pre-auth handshake phase: read frames until the panel answers the
    /// handshake with a valid nonce echo + tag. Any failure returns an error
    /// that the caller treats as fatal to the connection.
    async fn await_handshake(
        &self,
        read: &mut futures::stream::SplitStream<WsStream>,
        write: &Arc<tokio::sync::Mutex<WsWrite>>,
    ) -> AgentResult<()> {
        let deadline = tokio::time::Instant::now() + HANDSHAKE_TIMEOUT;
        loop {
            let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
            if remaining.is_zero() {
                return Err(AgentError::NetworkError(format!(
                    "handshake timed out after {}s",
                    HANDSHAKE_TIMEOUT.as_secs()
                )));
            }
            let msg = match tokio::time::timeout(remaining.min(WS_READ_IDLE_TIMEOUT), read.next())
                .await
            {
                Ok(Some(msg)) => msg,
                Ok(None) => {
                    return Err(AgentError::NetworkError(
                        "connection closed before handshake".to_string(),
                    ));
                }
                Err(_) => {
                    return Err(AgentError::NetworkError(format!(
                        "handshake timed out after {}s",
                        HANDSHAKE_TIMEOUT.as_secs()
                    )));
                }
            };
            match msg {
                Ok(Message::Text(text)) => {
                    let Ok(msg) = serde_json::from_str::<Value>(&text) else {
                        return Err(AgentError::SecurityViolation(
                            "invalid JSON before handshake".to_string(),
                        ));
                    };
                    match msg["type"].as_str().unwrap_or("") {
                        "node_handshake_response" => {
                            let api_key = self.config.server.api_key.trim().to_string();
                            let nonce = self.handshake_nonce.read().await.clone();
                            let node_id = self.config.server.node_id.clone();
                            let echoed = msg.get("nonce").and_then(|v| v.as_str());
                            let tag = msg
                                .get("authTag")
                                .or_else(|| msg.get("auth_tag"))
                                .or_else(|| msg.get("hmac"))
                                .and_then(|v| v.as_str());
                            if !verify_handshake_response(&api_key, &nonce, &node_id, echoed, tag) {
                                warn!(
                                    "Handshake response failed nonce/tag verification; closing connection"
                                );
                                *self.handshake_verified.write().await = false;
                                return Err(AgentError::SecurityViolation(
                                    "handshake verification failed".to_string(),
                                ));
                            }
                            info!("Handshake accepted by backend (nonce verified)");
                            *self.handshake_verified.write().await = true;
                            *self.consec_lockouts.write().await = 0;
                            self.apply_panel_upload_limit(&msg);
                            self.set_backend_connected(true).await;
                            return Ok(());
                        }
                        "error" => {
                            self.handle_panel_error(&msg).await;
                            return Err(AgentError::NetworkError(
                                "backend rejected handshake".to_string(),
                            ));
                        }
                        other => {
                            warn!(
                                "Dropping pre-handshake frame of type '{}' and closing connection",
                                other
                            );
                            return Err(AgentError::SecurityViolation(format!(
                                "pre-handshake frame of type '{}'",
                                other
                            )));
                        }
                    }
                }
                Ok(Message::Ping(payload)) => {
                    let _ = send_ws_with_timeout(write, Message::Pong(payload)).await;
                }
                Ok(Message::Pong(_)) => {}
                Ok(Message::Close(_)) => {
                    return Err(AgentError::NetworkError(
                        "backend closed connection before handshake".to_string(),
                    ));
                }
                Ok(Message::Binary(_)) => {
                    return Err(AgentError::SecurityViolation(
                        "binary frame before handshake".to_string(),
                    ));
                }
                Ok(_) => {}
                Err(e) => {
                    return Err(AgentError::NetworkError(format!(
                        "WebSocket error before handshake: {}",
                        e
                    )));
                }
            }
        }
    }

    /// Handle an `error` frame from the panel (auth lockout accounting).
    async fn handle_panel_error(&self, msg: &Value) {
        let error_type = msg["error"].as_str().unwrap_or("unknown");
        let retry_after = msg["retryAfterSeconds"].as_u64();
        // SEC-H-03: clamp to 300s ceiling + jitter; cap consecutive
        // lockouts so a malicious panel cannot park the agent forever.
        let mut lockouts = self.consec_lockouts.write().await;
        let apply_lockout = |secs: &mut Option<u64>, raw: u64, lockouts: &mut u32| {
            let (clamped, was_clamped) = clamp_retry_after(raw);
            if was_clamped {
                warn!("Clamped panel retryAfter {}s to {}s ceiling", raw, clamped);
            }
            *lockouts = (*lockouts + 1).min(MAX_CONSEC_LOCKOUTS + 1);
            let mut final_secs = clamped;
            if *lockouts > MAX_CONSEC_LOCKOUTS {
                final_secs = MAX_RETRY_AFTER_SECS;
                warn!(
                    "Consecutive lockouts ({}) exceed cap; forcing {}s cool-down",
                    *lockouts, final_secs
                );
            }
            *secs = Some(final_secs);
        };
        match error_type {
            "auth_lockout" => {
                let raw = retry_after.unwrap_or(60);
                warn!(
                    "Backend auth lockout active — must wait {}s before reconnecting",
                    raw
                );
                let mut slot = self.retry_after_seconds.write().await;
                apply_lockout(&mut slot, raw, &mut lockouts);
            }
            "auth_failed" => {
                let raw = retry_after.unwrap_or(5);
                warn!("Backend rejected auth credentials — retrying in {}s", raw);
                let mut slot = self.retry_after_seconds.write().await;
                apply_lockout(&mut slot, raw, &mut lockouts);
            }
            _ => {
                warn!("Backend error: {}", error_type);
            }
        }
    }

    async fn handle_message(
        &self,
        text: &str,
        write: &Arc<tokio::sync::Mutex<WsWrite>>,
    ) -> AgentResult<()> {
        let msg: Value = serde_json::from_str(text)?;

        // Extract request_id and message type for tracing
        let request_id = msg
            .get("requestId")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let msg_type = msg
            .get("type")
            .and_then(|v| v.as_str())
            .unwrap_or("unknown")
            .to_string();

        // Create tracing span with request_id propagation (not entered - stored for Send)
        let span = tracing::info_span!(
            "handle_message",
            request_id = %request_id,
            msg_type = %msg_type
        );
        let _guard = span.enter();

        // SEC-C-04: replay + freshness guard. Applies to every inbound frame
        // carrying a requestId; handshake/error frames bypass the
        // handshake_verified gate below. Duplicates or timestamps outside the
        // 5-minute window are dropped before any mutation.
        if let Some(rid) = msg.get("requestId").and_then(|v| v.as_str())
            && !rid.is_empty()
        {
            if let Some(ts) = msg.get("timestamp").and_then(|v| v.as_i64()).or_else(|| {
                msg.get("timestamp")
                    .and_then(|v| v.as_u64())
                    .map(|u| u as i64)
            }) {
                let now = crate::clock::now_millis();
                if !timestamp_in_window(ts, now) {
                    warn!("Dropping requestId {} outside 5-min window", rid);
                    return Ok(());
                }
            }
            let mut seen = self.seen_request_ids.lock().await;
            // Key on (requestId, type), not requestId alone: multi-step
            // streaming flows (prepare_restore_stream → finish_restore_stream)
            // deliberately reuse one requestId across different message
            // types. Keying on the id alone treated the second step as a
            // replay and dropped it, so a cross-node restore never finished.
            let dedup_key = match msg.get("type").and_then(|v| v.as_str()) {
                Some(kind) if !kind.is_empty() => format!("{}:{}", rid, kind),
                _ => rid.to_string(),
            };
            if seen.insert_or_duplicate(&dedup_key) {
                warn!("Dropping duplicate requestId {}", rid);
                return Ok(());
            }
        }

        // SEC-C-01: gate everything until the panel proves possession of the
        // api_key via the nonce echo + tag. The only frames allowed through
        // are the handshake response itself and terminal auth errors.
        let msg_type = msg["type"].as_str().unwrap_or("");
        if !*self.handshake_verified.read().await
            && !matches!(msg_type, "node_handshake_response" | "error")
        {
            warn!(
                "Dropping pre-handshake frame of type '{}' (no verified handshake)",
                msg_type
            );
            return Err(AgentError::SecurityViolation(
                "handshake not verified".to_string(),
            ));
        }

        // SEC-H-01: global in-flight bound. Non-blocking: panels get a busy
        // response instead of unbounded task/memory growth.
        let _slot = match self.inflight_slots.clone().try_acquire_owned() {
            Ok(p) => p,
            Err(_) => {
                if let Some(rid) = msg.get("requestId").and_then(|v| v.as_str()) {
                    let busy = json!({
                        "type": "busy",
                        "requestId": rid,
                        "error": "agent busy: too many in-flight commands",
                        "timestamp": crate::clock::now_millis(),
                    });
                    // NOTE: no outer write.lock() here — the helper locks internally.
                    let _ =
                        send_ws_with_timeout(write, Message::Text(busy.to_string().into())).await;
                }
                return Err(AgentError::InternalError("agent busy".to_string()));
            }
        };

        let kind = PanelMessageKind::parse(msg["type"].as_str().unwrap_or(""));
        match kind {
            PanelMessageKind::ServerControl if msg["action"].as_str() == Some("install") => {
                self.dispatch_install_operation(
                    msg.clone(),
                    server_lifecycle::InstallOperation::Install,
                    _slot,
                )
                .await;
            }
            PanelMessageKind::ServerControl => {
                // Spawned: start/stop/kill/restart can block for up to 30s
                // (restart waits for the container to stop), and running it
                // inline stalled every other server's inbound control traffic.
                let handler = self.clone();
                let msg = msg.clone();
                self.spawn_operation(async move {
                    let _inflight_slot = _slot;
                    if let Err(e) = handler.handle_server_control(&msg).await {
                        error!("Error in server_control handler: {}", e);
                        handler
                            .report_error(
                                ErrorLevel::Error,
                                "agent:server_control",
                                &format!("{}", e),
                                None,
                                None,
                            )
                            .await;
                    }
                })
                .await;
            }
            PanelMessageKind::InstallServer => {
                self.dispatch_install_operation(
                    msg.clone(),
                    server_lifecycle::InstallOperation::Install,
                    _slot,
                )
                .await;
            }
            PanelMessageKind::ReinstallServer => {
                self.dispatch_install_operation(
                    msg.clone(),
                    server_lifecycle::InstallOperation::Reinstall,
                    _slot,
                )
                .await;
            }
            PanelMessageKind::CancelInstallServer => {
                let handler = self.clone();
                let msg = msg.clone();
                // Cancellation must outlive the connection and cannot take the
                // install's per-server lock. server_lifecycle serializes only
                // the small registration transition with active_installs.
                self.spawn_installation_task(async move {
                    let _inflight_slot = _slot;
                    if let Err(error) = handler.cancel_install_server(&msg).await {
                        error!(
                            "cancel_install_server failed (reason: {} bytes; content withheld)",
                            error.to_string().len()
                        );
                        handler
                            .report_error(
                                ErrorLevel::Error,
                                "agent:cancel_install_server",
                                &error.to_string(),
                                None,
                                None,
                            )
                            .await;
                    }
                });
            }
            PanelMessageKind::RebuildServer => {
                self.dispatch_install_operation(
                    msg.clone(),
                    server_lifecycle::InstallOperation::Rebuild,
                    _slot,
                )
                .await;
            }
            PanelMessageKind::StartServer => {
                let handler = self.clone();
                let msg = msg.clone();
                self.spawn_operation(async move {
                    // SEC-H-01: per-server lock across validate->mutate->exec.
                    let __lock = handler.server_lock_for_msg(&msg).await;
                    let _guard = __lock.lock().await;
                    let request_id = msg["requestId"].as_str().map(|s| s.to_string());
                    let server_id = msg["serverId"]
                        .as_str()
                        .or_else(|| msg["serverUuid"].as_str())
                        .unwrap_or("unknown")
                        .to_string();
                    // Immediate accept-ack: start is long-running; completion is via
                    // server_state_update. requestFromAgent resolves on this ack.
                    handler
                        .emit_power_command_ack(
                            request_id.as_deref(),
                            &server_id,
                            "start",
                            true,
                            None,
                        )
                        .await;
                    if let Err(e) = handler.start_server_with_details(&msg).await {
                        error!("Error in start_server handler: {}", e);
                        handler
                            .report_error(
                                ErrorLevel::Error,
                                "agent:start_server",
                                &format!("{}", e),
                                None,
                                None,
                            )
                            .await;
                    }
                })
                .await;
            }
            PanelMessageKind::StopServer => {
                let request_id = msg["requestId"].as_str().map(|s| s.to_string());
                let server_uuid = msg["serverUuid"]
                    .as_str()
                    .ok_or_else(|| AgentError::InvalidRequest("Missing serverUuid".to_string()))?;
                let server_id = msg["serverId"].as_str().unwrap_or(server_uuid);
                let container_id = self.resolve_container_id(server_id, server_uuid).await;
                let stop_policy = parse_stop_policy(&msg);
                match self
                    .stop_server(server_id, container_id, &stop_policy)
                    .await
                {
                    Ok(()) => {
                        self.emit_power_command_ack(
                            request_id.as_deref(),
                            server_id,
                            "stop",
                            true,
                            None,
                        )
                        .await;
                    }
                    Err(e) => {
                        self.emit_power_command_ack(
                            request_id.as_deref(),
                            server_id,
                            "stop",
                            false,
                            Some(&e.to_string()),
                        )
                        .await;
                        return Err(e);
                    }
                }
            }
            PanelMessageKind::KillServer => {
                let request_id = msg["requestId"].as_str().map(|s| s.to_string());
                let server_uuid = msg["serverUuid"]
                    .as_str()
                    .ok_or_else(|| AgentError::InvalidRequest("Missing serverUuid".to_string()))?;
                let server_id = msg["serverId"].as_str().unwrap_or(server_uuid);
                let container_id = self.resolve_container_id(server_id, server_uuid).await;
                match self.kill_server(server_id, container_id).await {
                    Ok(()) => {
                        self.emit_power_command_ack(
                            request_id.as_deref(),
                            server_id,
                            "kill",
                            true,
                            None,
                        )
                        .await;
                    }
                    Err(e) => {
                        self.emit_power_command_ack(
                            request_id.as_deref(),
                            server_id,
                            "kill",
                            false,
                            Some(&e.to_string()),
                        )
                        .await;
                        return Err(e);
                    }
                }
            }
            PanelMessageKind::RestartServer => {
                let handler = self.clone();
                let msg = msg.clone();
                self.spawn_operation(async move {
                    // SEC-H-01: per-server lock across validate->mutate->exec.
                    let __lock = handler.server_lock_for_msg(&msg).await;
                    let _guard = __lock.lock().await;
                    let request_id = msg["requestId"].as_str().map(|s| s.to_string());
                    let Some(server_uuid) = msg["serverUuid"].as_str() else {
                        error!("Error in restart_server handler: Missing serverUuid");
                        handler
                            .report_error(
                                ErrorLevel::Error,
                                "agent:restart_server",
                                "restart_server message is missing serverUuid",
                                None,
                                None,
                            )
                            .await;
                        handler
                            .emit_power_command_ack(
                                request_id.as_deref(),
                                "unknown",
                                "restart",
                                false,
                                Some("Missing serverUuid"),
                            )
                            .await;
                        return;
                    };
                    let server_id = msg["serverId"].as_str().unwrap_or(server_uuid);
                    // Immediate accept-ack: restart is long-running (stop + start).
                    // Completion is via server_state_update.
                    handler
                        .emit_power_command_ack(
                            request_id.as_deref(),
                            server_id,
                            "restart",
                            true,
                            None,
                        )
                        .await;
                    let container_id = handler.resolve_container_id(server_id, server_uuid).await;
                    let stop_policy = parse_stop_policy(&msg);
                    let container_id_clone = container_id.clone();
                    if let Err(e) = handler
                        .stop_server(server_id, container_id_clone.clone(), &stop_policy)
                        .await
                    {
                        error!("Error in restart_server (stop) handler: {}", e);
                        handler
                            .report_error(
                                ErrorLevel::Error,
                                "agent:restart_server:stop",
                                &format!(
                                    "Restart of server {} aborted: stop phase failed: {}",
                                    server_id, e
                                ),
                                None,
                                Some(serde_json::json!({ "serverId": server_id })),
                            )
                            .await;
                        handler
                            .emit_server_state_update(
                                server_id,
                                "error",
                                Some(format!("Restart failed during stop: {}", e)),
                                None,
                                None,
                            )
                            .await
                            .ok();
                        return;
                    }
                    // Wait for container to actually stop (up to 30s) instead of hardcoded 2s
                    let wait_start = Instant::now();
                    loop {
                        if container_id_clone.is_empty() {
                            tokio::time::sleep(Duration::from_secs(1)).await;
                            break;
                        }
                        match handler
                            .runtime
                            .is_container_running(&container_id_clone)
                            .await
                        {
                            Ok(false) => break,
                            Ok(true) if wait_start.elapsed() > Duration::from_secs(30) => {
                                warn!(
                                    "Container {} did not stop within 30s, forcing kill",
                                    container_id_clone
                                );
                                if let Err(e) = handler
                                    .kill_server(server_id, container_id_clone.clone())
                                    .await
                                {
                                    error!("Force kill failed during restart: {}", e);
                                    handler
                                        .report_error(
                                            ErrorLevel::Error,
                                            "agent:restart_server:force_kill",
                                            &format!("{}", e),
                                            None,
                                            None,
                                        )
                                        .await;
                                }
                                break;
                            }
                            _ => {}
                        }
                        tokio::time::sleep(Duration::from_secs(1)).await;
                    }
                    if let Err(e) = handler.start_server_with_details(&msg).await {
                        error!("Error in restart_server (start) handler: {}", e);
                        handler
                            .report_error(
                                ErrorLevel::Error,
                                "agent:restart_server:start",
                                &format!("{}", e),
                                None,
                                None,
                            )
                            .await;
                    }
                })
                .await;
            }
            PanelMessageKind::DeleteServer => {
                // Spawned: delete walks the whole server directory tree
                // (unmount + recursive removal) and can take minutes; inline
                // execution stalled every other server's control traffic.
                let handler = self.clone();
                let msg = msg.clone();
                self.spawn_operation(async move {
                    // SEC-H-01: per-server lock across validate->mutate->exec.
                    let __lock = handler.server_lock_for_msg(&msg).await;
                    let _guard = __lock.lock().await;
                    let server_uuid = msg["serverUuid"].as_str().unwrap_or("");
                    let server_id = msg["serverId"].as_str().unwrap_or(server_uuid);
                    if let Err(e) = handler.delete_server(server_id, server_uuid).await {
                        error!("Error in delete_server handler: {}", e);
                        handler
                            .report_error(
                                ErrorLevel::Error,
                                "agent:delete_server",
                                &format!("{}", e),
                                None,
                                None,
                            )
                            .await;
                    }
                })
                .await;
            }
            PanelMessageKind::ConsoleInput => {
                // Kept inline (with the 5s-bounded stdin write) because
                // console commands are order-sensitive: spawning would let a
                // blocked command be overtaken by later ones. The bounded
                // write caps the worst-case read-loop delay.
                self.handle_console_input(&msg).await?
            }
            PanelMessageKind::FileOperation => {
                // Spawned: a "read" of a large file (up to 500 MB, base64
                // encoded) must not stall the shared read loop.
                let handler = self.clone();
                let msg = msg.clone();
                self.spawn_operation(async move {
                    if let Err(e) = handler.handle_file_operation(&msg).await {
                        warn!("file_operation handler failed: {}", e);
                    }
                })
                .await;
            }
            PanelMessageKind::CreateBackup => {
                let handler = self.clone();
                let msg = msg.clone();
                let write = Arc::clone(write);
                self.spawn_operation(async move {
                    // SEC-H-01: per-server lock across validate->mutate->exec.
                    let __lock = handler.server_lock_for_msg(&msg).await;
                    let _guard = __lock.lock().await;
                    if let Err(e) = handler.handle_create_backup(&msg, &write).await {
                        error!("Error in handle_create_backup handler: {}", e);
                        handler
                            .report_error(
                                ErrorLevel::Error,
                                "agent:create_backup",
                                &format!("{}", e),
                                None,
                                None,
                            )
                            .await;
                    }
                })
                .await;
            }
            PanelMessageKind::RestoreBackup => {
                let handler = self.clone();
                let msg = msg.clone();
                let write = Arc::clone(write);
                self.spawn_operation(async move {
                    // SEC-H-01: per-server lock across validate->mutate->exec.
                    let __lock = handler.server_lock_for_msg(&msg).await;
                    let _guard = __lock.lock().await;
                    if let Err(e) = handler.handle_restore_backup(&msg, &write).await {
                        error!("Error in handle_restore_backup handler: {}", e);
                        // Leave RESTORING immediately; the panel otherwise waits
                        // out the stuck-state watchdog before showing an error.
                        handler
                            .report_restore_failure(&msg, &format!("{}", e))
                            .await;
                        handler
                            .report_error(
                                ErrorLevel::Error,
                                "agent:restore_backup",
                                &format!("{}", e),
                                None,
                                None,
                            )
                            .await;
                    }
                })
                .await;
            }
            // download_backup streams a potentially multi-GB archive chunk by
            // chunk; resize_storage can run an unmount/fsck/resize cycle lasting
            // minutes; finish_restore_stream awaits a full tar extraction.
            // Spawned so none of them stall every other server's control
            // traffic behind one slow storage operation.
            PanelMessageKind::DeleteBackup => {
                let handler = self.clone();
                let msg = msg.clone();
                let write = Arc::clone(write);
                self.spawn_operation(async move {
                    // SEC-H-01: per-server lock across validate->mutate->exec.
                    let __lock = handler.server_lock_for_msg(&msg).await;
                    let _guard = __lock.lock().await;
                    if let Err(e) = handler.handle_delete_backup(&msg, &write).await {
                        warn!("delete_backup handler failed: {}", e);
                    }
                })
                .await;
            }
            PanelMessageKind::DownloadBackupStart => {
                let handler = self.clone();
                let msg = msg.clone();
                let write = Arc::clone(write);
                self.connection_tasks.lock().await.spawn(async move {
                    // SEC-H-01: per-server lock across validate->mutate->exec.
                    let __lock = handler.server_lock_for_msg(&msg).await;
                    let _guard = __lock.lock().await;
                    if let Err(e) = handler.handle_download_backup_start(&msg, &write).await {
                        warn!("download_backup_start handler failed: {}", e);
                    }
                });
            }
            PanelMessageKind::DownloadBackup => {
                let handler = self.clone();
                let msg = msg.clone();
                let write = Arc::clone(write);
                self.connection_tasks.lock().await.spawn(async move {
                    // SEC-H-01: per-server lock across validate->mutate->exec.
                    let __lock = handler.server_lock_for_msg(&msg).await;
                    let _guard = __lock.lock().await;
                    if let Err(e) = handler.handle_download_backup(&msg, &write).await {
                        warn!("download_backup handler failed: {}", e);
                    }
                });
            }
            PanelMessageKind::UploadBackupStart => {
                self.handle_upload_backup_start(&msg, write).await?
            }
            PanelMessageKind::UploadBackupChunk => {
                self.handle_upload_backup_chunk(&msg, write).await?
            }
            PanelMessageKind::UploadBackupComplete => {
                self.handle_upload_backup_complete(&msg, write).await?
            }
            PanelMessageKind::StartBackupStream => {
                let handler = self.clone();
                let msg = msg.clone();
                let write = Arc::clone(write);
                self.connection_tasks.lock().await.spawn(async move {
                    // SEC-H-01: per-server lock across validate->mutate->exec.
                    let __lock = handler.server_lock_for_msg(&msg).await;
                    let _guard = __lock.lock().await;
                    if let Err(e) = handler.handle_start_backup_stream(&msg, &write).await {
                        error!("Error in handle_start_backup_stream handler: {}", e);
                        handler
                            .report_error(
                                ErrorLevel::Error,
                                "agent:backup_stream",
                                &format!("{}", e),
                                None,
                                None,
                            )
                            .await;
                    }
                });
            }
            PanelMessageKind::BackupStreamFlow => {
                // Fast, allocation-free: just flips the stream's flow gate.
                if let Err(e) = self.handle_backup_stream_flow(&msg).await {
                    warn!("backup_stream_flow handler failed: {}", e);
                }
            }
            PanelMessageKind::PrepareRestoreStream => {
                self.handle_prepare_restore_stream(&msg, write).await?
            }
            PanelMessageKind::FinishRestoreStream => {
                // Spawned: awaits tar extraction of up to MAX_BACKUP_UPLOAD_BYTES.
                let handler = self.clone();
                let msg = msg.clone();
                let write = Arc::clone(write);
                self.connection_tasks.lock().await.spawn(async move {
                    // SEC-H-01: per-server lock across validate->mutate->exec.
                    let __lock = handler.server_lock_for_msg(&msg).await;
                    let _guard = __lock.lock().await;
                    if let Err(e) = handler.handle_finish_restore_stream(&msg, &write).await {
                        warn!("finish_restore_stream handler failed: {}", e);
                    }
                });
            }
            PanelMessageKind::CloneServerFiles => {
                let handler = self.clone();
                let msg = msg.clone();
                let write = Arc::clone(write);
                self.spawn_operation(async move {
                    // SEC-H-01: per-server lock across validate->mutate->exec.
                    let __lock = handler.server_lock_for_msg(&msg).await;
                    let _guard = __lock.lock().await;
                    if let Err(e) = handler.handle_clone_server_files(&msg, &write).await {
                        error!("Error in handle_clone_server_files handler: {}", e);
                        handler
                            .report_error(
                                ErrorLevel::Error,
                                "agent:clone_server_files",
                                &format!("{}", e),
                                None,
                                None,
                            )
                            .await;
                    }
                })
                .await;
            }
            PanelMessageKind::ClonePreflight => {
                let handler = self.clone();
                let msg = msg.clone();
                let write = Arc::clone(write);
                self.connection_tasks.lock().await.spawn(async move {
                    if let Err(e) = handler.handle_clone_preflight(&msg, &write).await {
                        warn!("clone_preflight handler failed: {}", e);
                    }
                });
            }
            PanelMessageKind::ResizeStorage => {
                // Spawned: shrink path can run an unmount + e2fsck cycle with a
                // 1-hour timeout; inline execution froze all control traffic.
                let handler = self.clone();
                let msg = msg.clone();
                let write = Arc::clone(write);
                self.spawn_operation(async move {
                    // SEC-H-01: per-server lock across validate->mutate->exec.
                    let __lock = handler.server_lock_for_msg(&msg).await;
                    let _guard = __lock.lock().await;
                    if let Err(e) = handler.handle_resize_storage(&msg, &write).await {
                        warn!("resize_storage handler failed: {}", e);
                    }
                })
                .await;
            }
            PanelMessageKind::ResumeConsole => self.resume_console(&msg).await?,
            PanelMessageKind::RequestImmediateStats => {
                let target = msg["serverId"].as_str();
                info!(
                    target = target.unwrap_or("all"),
                    "Received immediate stats request from backend"
                );
                if let Err(e) = self.send_resource_stats(target).await {
                    warn!("Failed to send immediate stats: {}", e);
                }
            }
            PanelMessageKind::UpdateAgent => {
                let target_version = msg
                    .get("targetVersion")
                    .and_then(|v| v.as_str())
                    .map(String::from);
                let target_version_display =
                    target_version.as_deref().unwrap_or("latest").to_string();
                info!(
                    "Received update_agent command from backend (target={})",
                    target_version_display
                );
                let msg_clone = msg.clone();
                let handler = self.clone();
                let write = Arc::clone(write);
                // Track in-flight update so agent_update_status can report progress.
                let started_at = crate::clock::now_rfc3339();
                {
                    let mut st = self.agent_update_state.write().await;
                    *st = Some(AgentUpdateState {
                        status: "downloading".to_string(),
                        progress: 10,
                        target_version: target_version.clone(),
                        error: None,
                        started_at: Some(started_at.clone()),
                    });
                }
                // Push live progress immediately (panel subscribed via admin SSE).
                {
                    let payload = json!({
                        "type": "agent_update_progress",
                        "requestId": msg.get("requestId"),
                        "status": "downloading",
                        "progress": 10,
                        "targetVersion": target_version,
                        "currentVersion": env!("CARGO_PKG_VERSION"),
                    });
                    let _ = send_ws_with_timeout(&write, Message::Text(payload.to_string().into()))
                        .await;
                }
                self.spawn_operation(async move {
                    // SEC-H-01: per-server lock across validate->mutate->exec.
                    let __lock = handler.server_lock_for_msg(&msg_clone).await;
                    let _guard = __lock.lock().await;
                    let updater = crate::updater::AgentUpdater::new(&handler.config);
                    // SEC-H-11: panel may request allowDowngrade; audited in updater.
                    let allow_downgrade = msg_clone
                        .get("allowDowngrade")
                        .or_else(|| msg_clone.get("allow_downgrade"))
                        .and_then(|v| v.as_bool())
                        .unwrap_or(false);
                    let options = crate::updater::UpdateOptions {
                        target_version,
                        allow_downgrade,
                    };
                    // Mid-flight heartbeat while download/apply runs (best-effort).
                    let progress_write = Arc::clone(&write);
                    let progress_handler = handler.clone();
                    let mid_target = options.target_version.clone();
                    let mid_req = msg_clone.get("requestId").cloned();
                    let mid_task = tokio::spawn(async move {
                        // 35% after a short delay (download likely underway)
                        tokio::time::sleep(std::time::Duration::from_secs(2)).await;
                        {
                            let mut st = progress_handler.agent_update_state.write().await;
                            if let Some(s) = st.as_mut()
                                && s.status == "downloading"
                                && s.progress < 35
                            {
                                s.progress = 35;
                            }
                        }
                        let payload = json!({
                            "type": "agent_update_progress",
                            "requestId": mid_req,
                            "status": "downloading",
                            "progress": 35,
                            "targetVersion": mid_target,
                            "currentVersion": env!("CARGO_PKG_VERSION"),
                        });
                        let _ = send_ws_with_timeout(
                            &progress_write,
                            Message::Text(payload.to_string().into()),
                        )
                        .await;
                        // 60% later
                        tokio::time::sleep(std::time::Duration::from_secs(3)).await;
                        {
                            let mut st = progress_handler.agent_update_state.write().await;
                            if let Some(s) = st.as_mut()
                                && s.status == "downloading"
                                && s.progress < 60
                            {
                                s.progress = 60;
                            }
                        }
                        let payload = json!({
                            "type": "agent_update_progress",
                            "requestId": mid_req,
                            "status": "downloading",
                            "progress": 60,
                            "targetVersion": mid_target,
                            "currentVersion": env!("CARGO_PKG_VERSION"),
                        });
                        let _ = send_ws_with_timeout(
                            &progress_write,
                            Message::Text(payload.to_string().into()),
                        )
                        .await;
                    });
                    match updater.update(&options).await {
                        Ok(_) => {
                            // Real apply() exec()s and never returns. Ok means
                            // already at target — do not fake an apply/restart.
                            mid_task.abort();
                            info!("Agent already at target version, update skipped");
                            {
                                let mut st = handler.agent_update_state.write().await;
                                *st = Some(AgentUpdateState {
                                    status: "completed".to_string(),
                                    progress: 100,
                                    target_version: options.target_version.clone(),
                                    error: None,
                                    started_at: st.as_ref().and_then(|s| s.started_at.clone()),
                                });
                            }
                            let payload = json!({
                                "type": "agent_update_progress",
                                "requestId": msg_clone.get("requestId"),
                                "status": "completed",
                                "progress": 100,
                                "targetVersion": options.target_version,
                                "currentVersion": env!("CARGO_PKG_VERSION"),
                            });
                            let _ = send_ws_with_timeout(
                                &write,
                                Message::Text(payload.to_string().into()),
                            )
                            .await;
                        }
                        Err(e) => {
                            mid_task.abort();
                            error!("Agent update failed: {}", e);
                            {
                                let mut st = handler.agent_update_state.write().await;
                                *st = Some(AgentUpdateState {
                                    status: "failed".to_string(),
                                    progress: 0,
                                    target_version: options.target_version.clone(),
                                    error: Some(e.to_string()),
                                    started_at: st.as_ref().and_then(|s| s.started_at.clone()),
                                });
                            }
                            handler
                                .report_error(
                                    ErrorLevel::Error,
                                    "agent:update",
                                    &format!("{}", e),
                                    None,
                                    None,
                                )
                                .await;
                            let payload = json!({
                                "type": "agent_update_failed",
                                "requestId": msg_clone.get("requestId"),
                                "error": e.to_string(),
                            });
                            let _ = send_ws_with_timeout(
                                &write,
                                Message::Text(payload.to_string().into()),
                            )
                            .await;
                        }
                    }
                })
                .await;
            }
            PanelMessageKind::AgentUpdateStatus => {
                let state = self.agent_update_state.read().await.clone();
                let (status, progress, target_version, error, started_at) = match state {
                    Some(s) => (
                        s.status,
                        s.progress,
                        s.target_version,
                        s.error,
                        s.started_at,
                    ),
                    None => ("idle".to_string(), 0, None, None, None),
                };
                let response = json!({
                    "type": "agent_update_status_response",
                    "requestId": msg.get("requestId"),
                    "currentVersion": env!("CARGO_PKG_VERSION"),
                    "targetVersion": target_version,
                    "status": status,
                    "progress": progress,
                    "error": error,
                    "startedAt": started_at,
                });
                let _ =
                    send_ws_with_timeout(write, Message::Text(response.to_string().into())).await;
            }
            PanelMessageKind::AgentStatus => {
                let config_path = self.config.agent.config_path.clone();
                let sftp_port = self.config.sftp.port;
                // SFTP enabled state: config `[sftp] enabled` with SFTP_ENABLED override.
                let sftp_enabled = crate::sftp_server::sftp_enabled_effective(&self.config);
                let msg_clone = msg.clone();
                let write = Arc::clone(write);
                self.connection_tasks.lock().await.spawn(async move {
                    // OS, kernel, and containerd version never change at runtime —
                    // cache them on first call to avoid repeated syscalls and subprocess spawns.
                    static CACHED_SYSINFO: OnceLock<(String, String, String)> = OnceLock::new();
                    let (os_info, kernel_version, containerd_version) = CACHED_SYSINFO
                        .get_or_init(|| {
                            let os_info = System::long_os_version().unwrap_or_default();
                            let kernel_version = System::kernel_version().unwrap_or_default();
                            // containerd version is queried synchronously here because
                            // OnceLock::get_or_init is sync; it runs once and is fast enough.
                            // Blocking ctr is fine inside OnceLock init (runs once), but keep it off
                            // the main async worker by using a dedicated thread when possible.
                            let containerd_version = std::thread::spawn(|| {
                                std::process::Command::new("ctr")
                                    .arg("version")
                                    .output()
                                    .ok()
                                    .and_then(|o| {
                                        if o.status.success() {
                                            String::from_utf8_lossy(&o.stdout)
                                                .lines()
                                                .find(|l| l.contains("Version:"))
                                                .map(|l| {
                                                    l.split(':')
                                                        .nth(1)
                                                        .unwrap_or("")
                                                        .trim()
                                                        .to_string()
                                                })
                                        } else {
                                            None
                                        }
                                    })
                                    .unwrap_or_default()
                            })
                            .join()
                            .unwrap_or_default();
                            (os_info, kernel_version, containerd_version)
                        })
                        .clone();

                    let uptime = crate::websocket_handler::get_uptime().await;

                    let response = json!({
                        "type": "agent_status_response",
                        "requestId": msg_clone.get("requestId"),
                        "uptime": uptime,
                        "osInfo": os_info,
                        "kernelVersion": kernel_version,
                        "containerRuntime": if containerd_version.is_empty() { Value::Null } else { Value::String(format!("containerd {}", containerd_version)) },
                        "configPath": if config_path.as_os_str().is_empty() { Value::Null } else { Value::String(config_path.display().to_string()) },
                        "sftpEnabled": sftp_enabled,
                        "sftpPort": sftp_port,
                    });
                    let _ = send_ws_with_timeout(&write, Message::Text(response.to_string().into())).await;
                });
            }
            PanelMessageKind::CreateNetwork => self.handle_create_network(&msg, write).await?,
            PanelMessageKind::RestartAgent => {
                info!("Received restart_agent command from backend");
                let msg_clone = msg.clone();
                let handler = self.clone();
                let write = Arc::clone(write);
                self.connection_tasks.lock().await.spawn(async move {
                    // Acknowledge the restart command
                    let ack = json!({
                        "type": "agent_restart_ack",
                        "requestId": msg_clone.get("requestId"),
                    });
                    {
                        let _ = send_ws_with_timeout(&write, Message::Text(ack.to_string().into()))
                            .await;
                    }
                    // Give the ack time to be sent before we shut down
                    tokio::time::sleep(std::time::Duration::from_millis(500)).await;
                    // Trigger graceful shutdown
                    let tx = handler.shutdown_tx.read().await.clone();
                    if let Some(tx) = tx {
                        let _ = tx.send(());
                    } else {
                        std::process::exit(0);
                    }
                });
            }
            PanelMessageKind::Ping => {
                let write = Arc::clone(write);
                let msg_clone = msg.clone();
                self.connection_tasks.lock().await.spawn(async move {
                    let pong = json!({
                        "type": "pong",
                        "requestId": msg_clone.get("requestId"),
                        "timestamp": crate::clock::now_rfc3339(),
                    });
                    let _ =
                        send_ws_with_timeout(&write, Message::Text(pong.to_string().into())).await;
                });
            }
            PanelMessageKind::AgentLogs => {
                let lines =
                    clamp_agent_log_lines(msg.get("lines").and_then(|v| v.as_u64()).unwrap_or(200));
                let (since, until) = parse_log_time_window(&msg);
                let msg_clone = msg.clone();
                let write = Arc::clone(write);
                self.connection_tasks.lock().await.spawn(async move {
                    // Re-parse the applied window for the fallback comparison.
                    let since_dt = since.as_deref().and_then(crate::clock::parse_rfc3339_utc);
                    let until_dt = until.as_deref().and_then(crate::clock::parse_rfc3339_utc);

                    // Try journalctl first (systemd-managed agents)
                    let mut journal_args: Vec<String> = vec![
                        "-u".to_string(),
                        "catalyst-agent".to_string(),
                        "-n".to_string(),
                        lines.to_string(),
                        "--no-pager".to_string(),
                        "--output=json".to_string(),
                    ];
                    if let Some(s) = &since {
                        journal_args.push("--since".to_string());
                        journal_args.push(s.clone());
                    }
                    if let Some(u) = &until {
                        journal_args.push("--until".to_string());
                        journal_args.push(u.clone());
                    }
                    let journal_output = tokio::process::Command::new("journalctl")
                        .args(&journal_args)
                        .output()
                        .await;

                    let logs: Vec<Value> = match &journal_output {
                        Ok(out) if out.status.success() && !out.stdout.is_empty() => {
                            // Parse journalctl JSON output
                            String::from_utf8_lossy(&out.stdout)
                                .lines()
                                .filter_map(|line| serde_json::from_str::<Value>(line).ok())
                                .map(|entry| {
                                    // __REALTIME_TIMESTAMP is microseconds since epoch — convert to ISO 8601
                                    let ts_iso = entry["__REALTIME_TIMESTAMP"]
                                        .as_str()
                                        .and_then(|v| v.parse::<u64>().ok())
                                        .map(|us| {
                                            crate::clock::from_unix_timestamp_micros(us as i64)
                                                .map(crate::clock::format_rfc3339)
                                                .unwrap_or_default()
                                        })
                                        .unwrap_or_default();
                                    json!({
                                        "timestamp": ts_iso,
                                        "level": match entry["PRIORITY"].as_str().unwrap_or("6") {
                                            "0" | "1" | "2" => "error",
                                            "3" => "warn",
                                            "4" => "info",
                                            "5" => "debug",
                                            _ => "trace",
                                        },
                                        "target": entry["CODE_FUNC"].as_str().unwrap_or("agent"),
                                        "message": entry["MESSAGE"].as_str().unwrap_or(""),
                                    })
                                })
                                .collect()
                        }
                        _ => {
                            // Fallback: try reading from /var/log/catalyst-agent/ or agent data dir
                            // Use tail-style reading to avoid loading huge files into memory.
                            let log_paths = vec![
                                "/var/log/catalyst-agent/agent.log",
                                "/opt/catalyst-agent/agent.log",
                            ];
                            let mut parsed = vec![];
                            for path in &log_paths {
                                if let Ok(content) = read_tail(path, lines).await {
                                    // Parse plain-text log lines
                                    // Expected format: YYYY-MM-DDTHH:MM:SS [LEVEL] module::path: message
                                    for line in content.lines() {
                                        if parsed.len() >= lines {
                                            break;
                                        }
                                        let (level, target, message) = parse_log_line(line);
                                        let ts = extract_timestamp(line);
                                        let in_window = match crate::clock::parse_rfc3339_utc(&ts) {
                                            Some(t) => {
                                                since_dt.is_none_or(|s| t >= s)
                                                    && until_dt.is_none_or(|u| t <= u)
                                            }
                                            // No usable timestamp: only keep when unfiltered.
                                            None => since_dt.is_none() && until_dt.is_none(),
                                        };
                                        if !in_window {
                                            continue;
                                        }
                                        parsed.push(json!({
                                            "timestamp": ts,
                                            "level": level,
                                            "target": target,
                                            "message": message,
                                        }));
                                    }
                                    break;
                                }
                            }
                            parsed
                        }
                    };

                    let response = json!({
                        "type": "agent_logs_response",
                        "requestId": msg_clone.get("requestId"),
                        "logs": logs,
                        "window": { "since": since, "until": until },
                    });
                    let _ =
                        send_ws_with_timeout(&write, Message::Text(response.to_string().into()))
                            .await;
                });
            }
            PanelMessageKind::AgentConfig => {
                let config_path = self.config.agent.config_path.clone();
                let write = Arc::clone(write);
                let msg_clone = msg.clone();
                self.connection_tasks.lock().await.spawn(async move {
                    let path = if config_path.as_os_str().is_empty() {
                        PathBuf::from("/opt/catalyst-agent/config.toml")
                    } else {
                        config_path
                    };
                    let path_str = path.display().to_string();
                    let raw_content = tokio::fs::read_to_string(&path).await.unwrap_or_default();
                    // Never return secrets (api_key, tokens, passwords) over node.read.
                    let content = redact_agent_config_secrets(&raw_content);
                    let metadata = tokio::fs::metadata(&path).await.ok();
                    let response = json!({
                        "type": "agent_config_response",
                        "requestId": msg_clone.get("requestId"),
                        "path": path_str,
                        "content": content,
                        "lastModified": metadata.and_then(|m| m.modified().ok())
                            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                            .and_then(|d| i64::try_from(d.as_secs()).ok())
                            .and_then(crate::clock::from_unix_timestamp)
                            .map(crate::clock::format_rfc3339),
                    });
                    let _ =
                        send_ws_with_timeout(&write, Message::Text(response.to_string().into()))
                            .await;
                });
            }
            PanelMessageKind::AgentConfigUpdate => {
                let config_path = self.config.agent.config_path.clone();
                let audit_config_path = config_path.clone();
                let content = msg
                    .get("content")
                    .and_then(|v| v.as_str())
                    .map(String::from);
                // SEC-H-04: allowlist — dangerous knobs need explicit
                // allowUnsafe=true plus a pre-write backup + audit log.
                let allow_unsafe = msg
                    .get("allowUnsafe")
                    .or_else(|| msg.get("allow_unsafe"))
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false);
                let handler_clone = self.clone();
                let write = Arc::clone(write);
                let msg_clone = msg.clone();
                self.spawn_operation(async move {
                    let path = if config_path.as_os_str().is_empty() {
                        PathBuf::from("/opt/catalyst-agent/config.toml")
                    } else {
                        config_path
                    };
                    let response = match content {
                        Some(c) => {
                            // Panel round-trips the redacted read view: keep
                            // the live api_key when the placeholder comes
                            // back so benign edits save.
                            let live = tokio::fs::read_to_string(&path).await.unwrap_or_default();
                            let c = restore_redacted_api_key(&c, &live);
                            // SEC-H-04 allowlist gate runs before TOML parse.
                            if let Err(gate_err) = validate_agent_config_update(&c, allow_unsafe) {
                                warn!("agent_config_update denied: {}", gate_err);
                                handler_clone
                                    .report_error(
                                        ErrorLevel::Warn,
                                        "agent:config_update_denied",
                                        &format!("agent_config_update denied: {}", gate_err),
                                        None,
                                        None,
                                    )
                                    .await;
                                json!({
                                    "type": "agent_config_update_response",
                                    "requestId": msg_clone.get("requestId"),
                                    "saved": false,
                                    "error": gate_err,
                                })
                            // Validate parseable TOML + required fields, then atomic write + 0600.
                            // NOTE: str::parse::<toml::Value>() only parses a
                            // single value — documents need toml::from_str.
                            } else {
                                match toml::from_str::<toml::Value>(&c) {
                                    Ok(parsed) => {
                                    let validation_err = (|| -> Option<String> {
                                        let table = parsed.as_table()?;
                                        let server = table.get("server")?.as_table()?;
                                        for key in [
                                            "backend_url",
                                            "node_id",
                                            "api_key",
                                            "hostname",
                                            "data_dir",
                                        ] {
                                            let val = server
                                                .get(key)
                                                .and_then(|v| v.as_str())
                                                .unwrap_or("")
                                                .trim();
                                            if val.is_empty() {
                                                return Some(format!(
                                                    "Missing required server.{} field",
                                                    key
                                                ));
                                            }
                                        }
                                        None
                                    })();
                                    if let Some(err) = validation_err {
                                        json!({
                                            "type": "agent_config_update_response",
                                            "requestId": msg_clone.get("requestId"),
                                            "saved": false,
                                            "error": err,
                                        })
                                    } else {
                                        // SEC-H-04: with allowUnsafe, back up current config
                                        // + audit before overwriting privileged knobs.
                                        if allow_unsafe
                                            && let Ok(raw) =
                                                tokio::fs::read_to_string(&path).await
                                            {
                                                let bak = path.with_extension("toml.panel-bak");
                                                let _ = tokio::fs::write(&bak, raw).await;
                                                handler_clone
                                                    .report_error(
                                                        ErrorLevel::Warn,
                                                        "agent:config_update_unsafe",
                                                        &format!(
                                                            "agent_config_update with allowUnsafe backed up to {} (path {})",
                                                            bak.display(),
                                                            audit_config_path.display()
                                                        ),
                                                        None,
                                                        None,
                                                    )
                                                    .await;
                                            }
                                        match atomic_write::atomic_write(&path, &c).await {
                                            Ok(_) => json!({
                                                "type": "agent_config_update_response",
                                                "requestId": msg_clone.get("requestId"),
                                                "saved": true,
                                            }),
                                            Err(e) => json!({
                                                "type": "agent_config_update_response",
                                                "requestId": msg_clone.get("requestId"),
                                                "saved": false,
                                                "error": e.to_string(),
                                            }),
                                        }
                                    }
                                }
                                Err(e) => json!({
                                    "type": "agent_config_update_response",
                                    "requestId": msg_clone.get("requestId"),
                                    "saved": false,
                                    "error": format!("Invalid TOML: {}", e),
                                }),
                                }
                            }
                        }
                        None => json!({
                            "type": "agent_config_update_response",
                            "requestId": msg_clone.get("requestId"),
                            "saved": false,
                            "error": "No content provided",
                        }),
                    };
                    let _ = send_ws_with_timeout(&write, Message::Text(response.to_string().into())).await;
                })
                .await;
            }
            PanelMessageKind::SetHostNetwork => self.handle_set_host_network(&msg, write).await?,
            PanelMessageKind::UpdateNetwork => self.handle_update_network(&msg, write).await?,
            PanelMessageKind::DeleteNetwork => self.handle_delete_network(&msg, write).await?,
            PanelMessageKind::AllocationAdded => self.handle_allocation_added(&msg).await?,
            PanelMessageKind::AllocationRemoved => self.handle_allocation_removed(&msg).await?,
            PanelMessageKind::AcceptEula => self.handle_eula_response(&msg, true).await?,
            PanelMessageKind::DeclineEula => self.handle_eula_response(&msg, false).await?,
            PanelMessageKind::NodeHandshakeResponse => {
                // SEC-C-01: the regular handshake happens in `await_handshake`
                // before this loop starts. A duplicate response is verified
                // again; a failed one is a SecurityViolation that closes the
                // socket.
                let api_key = self.config.server.api_key.trim().to_string();
                let nonce = self.handshake_nonce.read().await.clone();
                let node_id = self.config.server.node_id.clone();
                let echoed = msg.get("nonce").and_then(|v| v.as_str());
                let tag = msg
                    .get("authTag")
                    .or_else(|| msg.get("auth_tag"))
                    .or_else(|| msg.get("hmac"))
                    .and_then(|v| v.as_str());
                if !verify_handshake_response(&api_key, &nonce, &node_id, echoed, tag) {
                    warn!("Handshake response failed nonce/tag verification; closing connection");
                    *self.handshake_verified.write().await = false;
                    return Err(AgentError::SecurityViolation(
                        "handshake verification failed".to_string(),
                    ));
                }
                info!("Handshake accepted by backend (nonce verified)");
                *self.handshake_verified.write().await = true;
                *self.consec_lockouts.write().await = 0;
                self.apply_panel_upload_limit(&msg);
                self.set_backend_connected(true).await;
            }
            PanelMessageKind::FileUploadLimit => {
                self.apply_panel_upload_limit(&msg);
            }
            PanelMessageKind::Error => {
                self.handle_panel_error(&msg).await;
            }
            PanelMessageKind::Unknown => {
                warn!("Unknown message type: {}", msg["type"]);
            }
        }

        Ok(())
    }

    async fn handle_server_control(&self, msg: &Value) -> AgentResult<()> {
        let action = msg["action"]
            .as_str()
            .ok_or_else(|| AgentError::InvalidRequest("Missing action".to_string()))?;

        if msg["suspended"].as_bool().unwrap_or(false) {
            return Err(AgentError::InvalidRequest(
                "Server is suspended".to_string(),
            ));
        }

        let server_id = msg["serverId"]
            .as_str()
            .ok_or_else(|| AgentError::InvalidRequest("Missing serverId".to_string()))?;
        // SEC-H-01: per-server lock across validate->mutate->exec.
        let __server_lock = self.server_lock(server_id).await;
        let _guard = __server_lock.lock().await;

        let server_uuid = msg
            .get("serverUuid")
            .and_then(|value| value.as_str())
            .unwrap_or(server_id);
        let container_id = self.resolve_container_id(server_id, server_uuid).await;
        let stop_policy = parse_stop_policy(msg);

        match action {
            "install" => self.install_server(msg).await?,
            "start" => {
                if container_id.is_empty() {
                    return Err(AgentError::ContainerError(format!(
                        "Container not found for server {}",
                        server_id
                    )));
                }
                self.start_server(server_id, container_id).await?
            }
            "stop" => {
                self.stop_server(server_id, container_id, &stop_policy)
                    .await?
            }
            "kill" => self.kill_server(server_id, container_id).await?,
            "restart" => {
                // Match dedicated restart_server: wait up to 30s for stop, force-kill
                // if needed, then start with full details when available.
                // Capture start details before stop_server clears start_server_messages.
                let stored_start = self
                    .start_server_messages
                    .read()
                    .await
                    .get(server_id)
                    .cloned();
                let container_id_for_wait = container_id.clone();
                self.stop_server(server_id, container_id, &stop_policy)
                    .await?;
                let wait_start = Instant::now();
                loop {
                    if container_id_for_wait.is_empty() {
                        tokio::time::sleep(Duration::from_secs(1)).await;
                        break;
                    }
                    match self
                        .runtime
                        .is_container_running(&container_id_for_wait)
                        .await
                    {
                        Ok(false) => break,
                        Ok(true) if wait_start.elapsed() > Duration::from_secs(30) => {
                            warn!(
                                "Container {} did not stop within 30s during server_control restart, forcing kill",
                                container_id_for_wait
                            );
                            if let Err(e) = self
                                .kill_server(server_id, container_id_for_wait.clone())
                                .await
                            {
                                error!("Force kill failed during server_control restart: {}", e);
                                self.report_error(
                                    ErrorLevel::Error,
                                    "agent:restart_server:force_kill",
                                    &format!(
                                        "Force kill failed for server {} during restart: {}",
                                        server_id, e
                                    ),
                                    None,
                                    Some(serde_json::json!({ "serverId": server_id })),
                                )
                                .await;
                            }
                            break;
                        }
                        _ => {}
                    }
                    tokio::time::sleep(Duration::from_secs(1)).await;
                }
                // Prefer start_server_with_details when the original start message is
                // still available (env, mounts, ports); otherwise fall back to start.
                if let Some(stored) = stored_start {
                    self.start_server_with_details(&stored).await?;
                } else if msg.get("dockerImage").is_some()
                    || msg.get("image").is_some()
                    || msg.get("startupCommand").is_some()
                {
                    self.start_server_with_details(msg).await?;
                } else {
                    let container_id = self.resolve_container_id(server_id, server_uuid).await;
                    self.start_server(server_id, container_id).await?;
                }
            }
            _ => {
                return Err(AgentError::InvalidRequest(format!(
                    "Unknown action: {}",
                    action
                )));
            }
        }

        Ok(())
    }

    async fn handle_file_operation(&self, msg: &Value) -> AgentResult<()> {
        let op_type = msg
            .get("operation")
            .and_then(|value| value.as_str())
            .or_else(|| msg["type"].as_str())
            .ok_or_else(|| AgentError::InvalidRequest("Missing operation".to_string()))?;

        let server_id = msg["serverId"]
            .as_str()
            .ok_or_else(|| AgentError::InvalidRequest("Missing serverId".to_string()))?;

        // Use server_uuid for storage path (same as backup/restore operations)
        // Fall back to server_id if serverUuid is not provided
        let server_uuid = msg["serverUuid"].as_str().unwrap_or(server_id);

        let path = msg["path"]
            .as_str()
            .ok_or_else(|| AgentError::InvalidRequest("Missing path".to_string()))?;

        let request_id = msg["requestId"].as_str().map(|value| value.to_string());
        // SEC-H-13: file reads stream with a take(MAX+1) cap; panels can also
        // page via the "read_chunk" operation (offset + length).
        let result = match op_type {
            "read" => self.read_file_bounded(server_uuid, path).await.map(|data| {
                Some(json!({ "data": base64::engine::general_purpose::STANDARD.encode(data) }))
            }),
            "read_chunk" => {
                let offset = msg.get("offset").and_then(|v| v.as_u64()).unwrap_or(0);
                let length = msg
                    .get("length")
                    .and_then(|v| v.as_u64())
                    .unwrap_or(FILE_READ_CHUNK_BYTES as u64)
                    .min(FILE_READ_CHUNK_BYTES as u64)
                    .max(1);
                self.read_file_chunk(server_uuid, path, offset, length)
                    .await
                    .map(|(data, total)| {
                        Some(json!({
                            "data": base64::engine::general_purpose::STANDARD.encode(data),
                            "offset": offset,
                            "totalBytes": total,
                        }))
                    })
            }
            "write" => {
                let data = msg["data"]
                    .as_str()
                    .ok_or_else(|| AgentError::InvalidRequest("Missing data".to_string()))?;
                self.file_manager
                    .write_file(server_uuid, path, data)
                    .await
                    .map(|_| None)
            }
            "delete" => self
                .file_manager
                .delete_file(server_uuid, path)
                .await
                .map(|_| None),
            "rename" => {
                let to = msg["to"]
                    .as_str()
                    .ok_or_else(|| AgentError::InvalidRequest("Missing 'to' path".to_string()))?;
                self.file_manager
                    .rename_file(server_uuid, path, to)
                    .await
                    .map(|_| None)
            }
            "list" => self
                .file_manager
                .list_dir(server_uuid, path)
                .await
                .map(|entries| Some(json!({ "entries": entries }))),
            "mkdir" => self
                .file_manager
                .mkdir(server_uuid, path)
                .await
                .map(|_| None),
            _ => {
                return Err(AgentError::InvalidRequest(format!(
                    "Unknown file operation: {}",
                    op_type
                )));
            }
        };

        if let Some(request_id) = request_id.as_deref() {
            let payload = match &result {
                Ok(data) => json!({
                    "type": "file_operation_response",
                    "requestId": request_id,
                    "serverId": server_id,
                    "operation": op_type,
                    "path": path,
                    "success": true,
                    "data": data,
                }),
                Err(err) => json!({
                    "type": "file_operation_response",
                    "requestId": request_id,
                    "serverId": server_id,
                    "operation": op_type,
                    "path": path,
                    "success": false,
                    "error": err.to_string(),
                }),
            };
            let writer = { self.write.read().await.clone() };
            if let Some(ws) = writer {
                // SEC-H-05: timeout-bounded send.
                let _ = send_ws_with_timeout(&ws, Message::Text(payload.to_string().into())).await;
            }
        }

        result.map(|_| ())
    }

    /// SEC-H-01/13: bounded whole-file read — streaming take(MAX+1) so a
    /// 10 GiB file can never be buffered into RAM at once.
    pub(crate) async fn read_file_bounded(
        &self,
        server_uuid: &str,
        path: &str,
    ) -> AgentResult<Vec<u8>> {
        let full = self
            .file_manager
            .resolve_path_async(server_uuid, path)
            .await?;
        let meta = tokio::fs::metadata(&full)
            .await
            .map_err(|e| AgentError::FileSystemError(format!("Cannot access file: {}", e)))?;
        let max = self.file_manager.max_file_size();
        if meta.len() > max {
            return Err(AgentError::FileSystemError(format!(
                "File too large: {} > {}MB",
                meta.len(),
                max / 1024 / 1024
            )));
        }
        // take(MAX+1): detect over-limit growth between stat and read.
        let cap = max.saturating_add(1);
        let file = tokio::fs::File::open(&full)
            .await
            .map_err(|e| AgentError::FileSystemError(format!("Failed to read file: {}", e)))?;
        use tokio::io::AsyncReadExt;
        let mut limited = file.take(cap);
        let mut buf = Vec::new();
        limited
            .read_to_end(&mut buf)
            .await
            .map_err(|e| AgentError::FileSystemError(format!("Failed to read file: {}", e)))?;
        if buf.len() as u64 > max {
            return Err(AgentError::FileSystemError("File too large".to_string()));
        }
        Ok(buf)
    }

    /// SEC-H-13: chunk-loop read for the file read protocol (offset+length).
    pub(crate) async fn read_file_chunk(
        &self,
        server_uuid: &str,
        path: &str,
        offset: u64,
        length: u64,
    ) -> AgentResult<(Vec<u8>, u64)> {
        let full = self
            .file_manager
            .resolve_path_async(server_uuid, path)
            .await?;
        let meta = tokio::fs::metadata(&full)
            .await
            .map_err(|e| AgentError::FileSystemError(format!("Cannot access file: {}", e)))?;
        let total = meta.len();
        if offset > total {
            return Err(AgentError::InvalidRequest("offset past EOF".to_string()));
        }
        let want = length.min(total - offset).min(FILE_READ_CHUNK_BYTES as u64);
        let file = tokio::fs::File::open(&full)
            .await
            .map_err(|e| AgentError::FileSystemError(format!("Failed to read file: {}", e)))?;
        use tokio::io::{AsyncReadExt, AsyncSeekExt};
        let mut f = file;
        f.seek(std::io::SeekFrom::Start(offset))
            .await
            .map_err(|e| AgentError::FileSystemError(format!("seek failed: {}", e)))?;
        let mut buf = vec![0u8; want as usize];
        let mut filled = 0;
        while filled < buf.len() {
            let n = f
                .read(&mut buf[filled..])
                .await
                .map_err(|e| AgentError::FileSystemError(format!("read failed: {}", e)))?;
            if n == 0 {
                break;
            }
            filled += n;
        }
        buf.truncate(filled);
        Ok((buf, total))
    }

    /// Advertise the source data size and the target filesystem's free space
    /// so the panel can refuse a full clone that would not fit. Best-effort:
    /// any field that cannot be measured is simply omitted.
    async fn handle_clone_preflight(
        &self,
        msg: &Value,
        write: &Arc<tokio::sync::Mutex<WsWrite>>,
    ) -> AgentResult<()> {
        let request_id = msg.get("requestId").cloned().unwrap_or(Value::Null);
        let server_id = msg["serverId"].as_str().unwrap_or("").to_string();
        let source_uuid = msg["sourceServerUuid"].as_str().unwrap_or("");
        let target_data_dir = msg["targetServerDataDir"].as_str().unwrap_or("");

        let mut response = json!({
            "type": "clone_preflight_response",
            "requestId": request_id,
            "serverId": server_id,
            "success": true,
        });

        if !source_uuid.is_empty()
            && shell_utils::validate_safe_path_segment(source_uuid, "sourceServerUuid").is_ok()
        {
            let source_dir = self.config.server.data_dir.join(source_uuid);
            if source_dir.exists()
                && let Ok(bytes) = directory_size_bytes(&source_dir).await
            {
                response["sourceBytes"] = json!(bytes);
            }
        }

        if !target_data_dir.is_empty() {
            // SECURITY: `targetServerDataDir` is client-supplied. Probe only the
            // node's own data dir (canonicalised); anything else would turn the
            // agent into a root-privileged free-space oracle for arbitrary host
            // paths. A non-existent/foreign path falls back to the data dir.
            let data_dir = self
                .config
                .server
                .data_dir
                .canonicalize()
                .unwrap_or_else(|_| self.config.server.data_dir.clone());
            let probe = match std::path::PathBuf::from(target_data_dir).canonicalize() {
                Ok(p) if p == data_dir || p.starts_with(&data_dir) => p,
                _ => data_dir,
            };
            if let Ok(vfs) = nix::sys::statvfs::statvfs(probe.as_path()) {
                response["targetFreeBytes"] =
                    json!(vfs.blocks_available().saturating_mul(vfs.fragment_size()));
            }
        }

        send_ws_with_timeout(write, Message::Text(response.to_string().into()))
            .await
            .map_err(|e| AgentError::NetworkError(e.to_string()))?;
        Ok(())
    }

    async fn handle_clone_server_files(
        &self,
        msg: &Value,
        _write: &Arc<tokio::sync::Mutex<WsWrite>>,
    ) -> AgentResult<()> {
        let request_id = msg.get("requestId").cloned().unwrap_or(Value::Null);
        let source_uuid = msg["sourceServerUuid"]
            .as_str()
            .ok_or_else(|| AgentError::InvalidRequest("Missing sourceServerUuid".to_string()))?;
        let target_uuid = msg["targetServerUuid"]
            .as_str()
            .ok_or_else(|| AgentError::InvalidRequest("Missing targetServerUuid".to_string()))?;
        let server_id = msg["serverId"].as_str().unwrap_or(target_uuid);

        shell_utils::validate_safe_path_segment(source_uuid, "sourceServerUuid")?;
        shell_utils::validate_safe_path_segment(target_uuid, "targetServerUuid")?;

        let source_dir = self.config.server.data_dir.join(source_uuid);
        let target_dir = self.config.server.data_dir.join(target_uuid);

        if !source_dir.exists() {
            let event = json!({
                "type": "clone_files_complete",
                "requestId": request_id,
                "serverId": server_id,
                "success": false,
                "error": format!("Source server directory not found: {}", source_dir.display()),
            });
            // P1-27: completion must survive a disconnect — send now or replay.
            self.send_or_buffer_event(&event.to_string()).await?;
            return Ok(());
        }

        if source_dir == target_dir {
            let event = json!({
                "type": "clone_files_complete",
                "requestId": request_id,
                "serverId": server_id,
                "success": false,
                "error": "Source and target directories are identical",
            });
            self.send_or_buffer_event(&event.to_string()).await?;
            return Ok(());
        }

        // A symlink planted at either server root would make the `cp -a` below
        // (and the target cleanup) operate on its referent as root. Both dirs
        // are `<data_dir>/<uuid>` and must be real directories.
        for dir in [&source_dir, &target_dir] {
            if std::fs::symlink_metadata(dir).is_ok_and(|m| m.file_type().is_symlink()) {
                let event = json!({
                    "type": "clone_files_complete",
                    "requestId": request_id,
                    "serverId": server_id,
                    "success": false,
                    "error": format!(
                        "Refusing to clone: {} is a symbolic link",
                        dir.display()
                    ),
                });
                self.send_or_buffer_event(&event.to_string()).await?;
                return Ok(());
            }
        }

        // A retry must not merge into a partial copy: start from a clean target.
        if target_dir.exists()
            && let Err(e) = tokio::fs::remove_dir_all(&target_dir).await
        {
            let event = json!({
                "type": "clone_files_complete",
                "requestId": request_id,
                "serverId": server_id,
                "success": false,
                "error": format!("Failed to clear target directory: {}", e),
            });
            self.send_or_buffer_event(&event.to_string()).await?;
            return Ok(());
        }
        tokio::fs::create_dir_all(&target_dir).await.map_err(|e| {
            AgentError::IoError(format!("Failed to create target directory: {}", e))
        })?;

        info!(
            "Cloning files from {} to {}",
            source_dir.display(),
            target_dir.display()
        );

        // Use cp -a to copy all files preserving permissions, ownership, symlinks.
        // SEC-7: env_clear + PATH/LANG allow-list so children never inherit
        // NODE_API_KEY (hidepid=2 recommended per config.rs).
        let safe_path = std::env::var("PATH").unwrap_or_else(|_| {
            "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin".to_string()
        });
        let status = tokio::process::Command::new("cp")
            .arg("-a")
            .arg(format!("{}/.", source_dir.display()))
            .arg(&target_dir)
            .env_clear()
            .env("PATH", safe_path)
            .env("LANG", "C.UTF-8")
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::piped())
            .status()
            .await
            .map_err(|e| AgentError::IoError(format!("Failed to spawn cp: {}", e)))?;

        if !status.success() {
            let event = json!({
                "type": "clone_files_complete",
                "requestId": request_id,
                "serverId": server_id,
                "success": false,
                "error": format!("cp -a exited with code {}", status.code().unwrap_or(-1)),
            });
            self.send_or_buffer_event(&event.to_string()).await?;
            return Ok(());
        }

        // Security: validate symlinks in cloned files — cp -a preserves symlinks,
        // and a malicious source server could contain symlinks that escape the
        // server directory (UF-08).
        let canonical_base = tokio::fs::canonicalize(&target_dir)
            .await
            .unwrap_or_else(|_| target_dir.clone());
        let mut dangerous = Vec::new();
        if let Err(e) = self
            .check_restore_symlinks(&target_dir, &canonical_base, &mut dangerous)
            .await
        {
            warn!("Symlink scan failed after clone: {}", e);
        }
        if !dangerous.is_empty() {
            warn!(
                "Removing {} dangerous symlinks from cloned server {}",
                dangerous.len(),
                target_uuid
            );
            for link in &dangerous {
                if let Some(link_path) = link.split(" -> ").next() {
                    let _ = tokio::fs::remove_file(link_path).await;
                }
            }
        }

        // Chown the target directory to the container user
        if let Err(e) = chown_to_container_user(&target_dir).await {
            warn!("Failed to chown cloned files: {}", e);
        }

        info!("File clone complete for {} -> {}", source_uuid, target_uuid);

        let copied_bytes = directory_size_bytes(&target_dir).await.unwrap_or(0);
        let event = json!({
            "type": "clone_files_complete",
            "requestId": request_id,
            "serverId": server_id,
            "success": true,
            "bytes": copied_bytes,
        });
        self.send_or_buffer_event(&event.to_string()).await?;

        Ok(())
    }

    async fn handle_resize_storage(
        &self,
        msg: &Value,
        _write: &Arc<tokio::sync::Mutex<WsWrite>>,
    ) -> AgentResult<()> {
        let server_id = msg["serverId"]
            .as_str()
            .ok_or_else(|| AgentError::InvalidRequest("Missing serverId".to_string()))?;
        let server_uuid = msg["serverUuid"]
            .as_str()
            .ok_or_else(|| AgentError::InvalidRequest("Missing serverUuid".to_string()))?;
        let allocated_disk_mb = msg["allocatedDiskMb"]
            .as_u64()
            .ok_or_else(|| AgentError::InvalidRequest("Missing allocatedDiskMb".to_string()))?;

        // SECURITY: server_uuid is joined into data_dir/<uuid> and the image
        // path images/<uuid>.img feeding fallocate/resize2fs/e2fsck. Reject
        // traversal/absolute ids so a malformed message cannot target
        // arbitrary host paths.
        crate::shell_utils::validate_safe_path_segment(server_id, "serverId")?;
        crate::shell_utils::validate_safe_path_segment(server_uuid, "serverUuid")?;

        let server_dir = PathBuf::from(self.config.server.data_dir.as_path()).join(server_uuid);
        let allow_online_grow = true;

        let result = self
            .storage_manager
            .resize(
                server_uuid,
                &server_dir,
                allocated_disk_mb,
                allow_online_grow,
            )
            .await;

        let event = match &result {
            Ok(_) => json!({
                "type": "storage_resize_complete",
                "serverId": server_id,
                "serverUuid": server_uuid,
                "allocatedDiskMb": allocated_disk_mb,
                "success": true,
            }),
            Err(err) => json!({
                "type": "storage_resize_complete",
                "serverId": server_id,
                "serverUuid": server_uuid,
                "allocatedDiskMb": allocated_disk_mb,
                "success": false,
                "error": err.to_string(),
            }),
        };

        // P1-27: completion must survive a disconnect — send now or replay.
        self.send_or_buffer_event(&event.to_string()).await?;

        result?;

        Ok(())
    }

    async fn handle_create_network(
        &self,
        msg: &Value,
        write: &Arc<tokio::sync::Mutex<WsWrite>>,
    ) -> AgentResult<()> {
        let request_id = msg.get("requestId").cloned().unwrap_or(Value::Null);
        let network = self.parse_network_config(msg)?;

        let result = self.network_manager.create_network(&network).await;

        let event = match &result {
            Ok(_) => json!({
                "type": "network_created",
                "requestId": request_id,
                "networkName": network.name,
                "success": true,
            }),
            Err(err) => json!({
                "type": "network_created",
                "requestId": request_id,
                "networkName": network.name,
                "success": false,
                "error": err.to_string(),
            }),
        };

        send_ws_with_timeout(write, Message::Text(event.to_string().into()))
            .await
            .map_err(|e| AgentError::NetworkError(e.to_string()))?;

        result?;

        Ok(())
    }

    /// Panel-driven node policy: permit or deny `networkMode: "host"`.
    /// Applies to the live runtime immediately and persists the value to
    /// config.toml so it survives agent restarts. Narrowly scoped on purpose:
    /// unlike agent_config_update it never rewrites the whole file (which
    /// would need the redacted secrets).
    async fn handle_set_host_network(
        &self,
        msg: &Value,
        write: &Arc<tokio::sync::Mutex<WsWrite>>,
    ) -> AgentResult<()> {
        let request_id = msg.get("requestId").cloned().unwrap_or(Value::Null);
        let enabled = match msg.get("enabled").and_then(|v| v.as_bool()) {
            Some(v) => v,
            None => {
                let response = json!({
                    "type": "set_host_network_response",
                    "requestId": request_id,
                    "success": false,
                    "error": "enabled (boolean) is required",
                });
                send_ws_with_timeout(write, Message::Text(response.to_string().into()))
                    .await
                    .map_err(|e| AgentError::NetworkError(e.to_string()))?;
                return Ok(());
            }
        };

        self.runtime.set_allow_host_network(enabled);

        let config_path = self.config.agent.config_path.clone();
        let path = if config_path.as_os_str().is_empty() {
            PathBuf::from("/opt/catalyst-agent/config.toml")
        } else {
            config_path
        };
        let mut persisted = false;
        let mut persist_error: Option<String> = None;
        match tokio::fs::read_to_string(&path).await {
            Ok(raw) => {
                let patched = apply_host_network_setting(&raw, enabled);
                match atomic_write::atomic_write(&path, &patched).await {
                    Ok(_) => persisted = true,
                    Err(e) => persist_error = Some(e.to_string()),
                }
            }
            Err(e) => persist_error = Some(e.to_string()),
        }

        if persisted {
            info!(
                "Host networking {} by panel request (persisted to {})",
                if enabled { "enabled" } else { "disabled" },
                path.display()
            );
        } else {
            warn!(
                "Host networking {} live but not persisted: {}",
                if enabled { "enabled" } else { "disabled" },
                persist_error.as_deref().unwrap_or("unknown error")
            );
        }

        let response = json!({
            "type": "set_host_network_response",
            "requestId": request_id,
            "success": true,
            "allowHostNetwork": enabled,
            "persisted": persisted,
            "error": persist_error,
        });
        send_ws_with_timeout(write, Message::Text(response.to_string().into()))
            .await
            .map_err(|e| AgentError::NetworkError(e.to_string()))?;

        Ok(())
    }

    async fn handle_update_network(
        &self,
        msg: &Value,
        write: &Arc<tokio::sync::Mutex<WsWrite>>,
    ) -> AgentResult<()> {
        let request_id = msg.get("requestId").cloned().unwrap_or(Value::Null);
        let old_name = msg["oldName"]
            .as_str()
            .ok_or_else(|| AgentError::InvalidRequest("Missing oldName".to_string()))?;

        let network = self.parse_network_config(msg)?;

        let result = self
            .network_manager
            .update_network(old_name, &network)
            .await;

        let event = match &result {
            Ok(_) => json!({
                "type": "network_updated",
                "requestId": request_id,
                "oldName": old_name,
                "networkName": network.name,
                "success": true,
            }),
            Err(err) => json!({
                "type": "network_updated",
                "requestId": request_id,
                "oldName": old_name,
                "networkName": network.name,
                "success": false,
                "error": err.to_string(),
            }),
        };

        send_ws_with_timeout(write, Message::Text(event.to_string().into()))
            .await
            .map_err(|e| AgentError::NetworkError(e.to_string()))?;

        result?;

        Ok(())
    }

    async fn handle_delete_network(
        &self,
        msg: &Value,
        write: &Arc<tokio::sync::Mutex<WsWrite>>,
    ) -> AgentResult<()> {
        let request_id = msg.get("requestId").cloned().unwrap_or(Value::Null);
        let network_name = msg["networkName"]
            .as_str()
            .ok_or_else(|| AgentError::InvalidRequest("Missing networkName".to_string()))?;

        let result = self.network_manager.delete_network(network_name).await;

        let event = match &result {
            Ok(_) => json!({
                "type": "network_deleted",
                "requestId": request_id,
                "networkName": network_name,
                "success": true,
            }),
            Err(err) => json!({
                "type": "network_deleted",
                "requestId": request_id,
                "networkName": network_name,
                "success": false,
                "error": err.to_string(),
            }),
        };

        send_ws_with_timeout(write, Message::Text(event.to_string().into()))
            .await
            .map_err(|e| AgentError::NetworkError(e.to_string()))?;

        result?;

        Ok(())
    }

    pub(crate) fn parse_network_config(&self, msg: &Value) -> AgentResult<CniNetworkConfig> {
        Ok(CniNetworkConfig {
            name: msg["networkName"]
                .as_str()
                .ok_or_else(|| AgentError::InvalidRequest("Missing networkName".to_string()))?
                .to_string(),
            interface: msg["interface"].as_str().map(|s| s.to_string()),
            cidr: msg["cidr"].as_str().map(|s| s.to_string()),
            gateway: msg["gateway"].as_str().map(|s| s.to_string()),
            range_start: msg["rangeStart"].as_str().map(|s| s.to_string()),
            range_end: msg["rangeEnd"].as_str().map(|s| s.to_string()),
        })
    }

    pub(crate) async fn emit_server_state_update(
        &self,
        server_id: &str,
        state: &str,
        reason: Option<String>,
        port_bindings: Option<HashMap<u16, u16>>,
        exit_code: Option<i32>,
    ) -> AgentResult<()> {
        let msg = ServerStateUpdate {
            ty: "server_state_update",
            serverId: server_id,
            state,
            timestamp: crate::clock::now_millis(),
            reason,
            portBindings: port_bindings,
            exitCode: exit_code,
        };
        let text = serde_json::to_string(&msg).unwrap_or_default();

        debug!("Emitting state update: {}", text);

        // Critical state transitions must survive a disconnect: send now, or
        // persist for replay on the next connection.
        self.send_or_buffer_event(&text).await
    }

    /// Echo a power-command acknowledgement so the panel's requestFromAgent
    /// can resolve. Only sent when the inbound message carried a requestId.
    pub(crate) async fn emit_power_command_ack(
        &self,
        request_id: Option<&str>,
        server_id: &str,
        action: &str,
        success: bool,
        error: Option<&str>,
    ) {
        let Some(request_id) = request_id.filter(|id| !id.is_empty()) else {
            return;
        };

        let mut payload = json!({
            "type": "power_command_ack",
            "requestId": request_id,
            "serverId": server_id,
            "action": action,
            "success": success,
            "timestamp": crate::clock::now_millis(),
        });
        if let Some(err) = error {
            payload["error"] = json!(err);
        }

        let text = match serde_json::to_string(&payload) {
            Ok(t) => t,
            Err(_) => return,
        };

        let writer = self.verified_writer().await;
        if let Some(ws) = writer {
            // SEC-H-05: every send goes through the timeout helper.
            if let Err(err) = send_ws_with_timeout(&ws, Message::Text(text.into())).await {
                warn!(
                    "Failed to send power_command_ack for {} ({}): {}",
                    action, server_id, err
                );
            }
        }
    }

    /// True while a live, handshake-verified WebSocket write half is installed.
    /// Console tails use this to hold their read offsets across a disconnect
    /// (P1-25): the log files themselves buffer the gap until the socket returns.
    pub async fn has_live_writer(&self) -> bool {
        self.verified_writer().await.is_some()
    }

    /// Best-effort console delivery. Returns `true` only when the data reached
    /// a live connection (or was empty). Callers that track read offsets must
    /// not advance past undelivered bytes (P1-25) so a reconnect re-reads and
    /// re-emits the gap instead of losing it.
    pub async fn emit_console_output(
        &self,
        server_id: &str,
        stream: &str,
        data: &str,
    ) -> AgentResult<bool> {
        if data.is_empty() {
            return Ok(true);
        }

        // SEC-H-05: console is best-effort. Sanitize ANSI/CSI/OSC on emit so
        // terminal escapes from game output cannot attack panel terminals,
        // then report non-delivery (don't error) when the slow consumer times
        // out or the socket is down.
        let clean = sanitize_console_text(data);
        let msg = ConsoleOutput {
            ty: "console_output",
            serverId: server_id,
            stream,
            data: &clean,
            timestamp: crate::clock::now_millis(),
        };
        let text = serde_json::to_string(&msg).unwrap_or_default();

        let writer = self.verified_writer().await;
        if let Some(ws) = writer {
            if let Err(err) = send_ws_with_timeout(&ws, Message::Text(text.into())).await {
                debug!(
                    "console_output not delivered for server {} (slow consumer: {})",
                    server_id, err
                );
                return Ok(false);
            }
            debug!(
                "console_output sent for server {} ({} bytes)",
                server_id,
                data.len()
            );
            return Ok(true);
        }

        debug!(
            "console_output not delivered for server {} — no active verified WebSocket",
            server_id
        );
        Ok(false)
    }

    pub(crate) async fn emit_eula_required(
        &self,
        server_id: &str,
        server_uuid: &str,
        eula_text: &str,
        server_dir: &str,
    ) -> AgentResult<()> {
        let msg = EulaRequired {
            ty: "eula_required",
            serverId: server_id,
            serverUuid: server_uuid,
            eulaText: eula_text,
            serverDir: server_dir,
            timestamp: crate::clock::now_millis(),
        };
        let text = serde_json::to_string(&msg).unwrap_or_default();

        info!("Emitting eula_required for server {}", server_id);

        let writer = self.verified_writer().await;
        if let Some(ws) = writer {
            // SEC-H-05: timeout-bounded send; eula stays best-effort.
            if let Err(err) = send_ws_with_timeout(&ws, Message::Text(text.into())).await {
                debug!("eula_required dropped for {}: {}", server_id, err);
            }
        }

        Ok(())
    }

    async fn handle_allocation_added(&self, msg: &Value) -> AgentResult<()> {
        let server_id = msg["serverId"]
            .as_str()
            .ok_or_else(|| AgentError::InvalidRequest("Missing serverId".to_string()))?;
        let server_uuid = msg["serverUuid"].as_str().unwrap_or(server_id);
        let host_port = msg["hostPort"]
            .as_u64()
            .ok_or_else(|| AgentError::InvalidRequest("Missing hostPort".to_string()))?;
        if host_port == 0 || host_port > u16::MAX as u64 {
            return Err(AgentError::InvalidRequest(
                "Invalid hostPort: out of valid range".to_string(),
            ));
        }
        let host_port = host_port as u16;
        let container_ip = msg["containerIp"].as_str().unwrap_or("");
        let protocol = msg["protocol"].as_str().unwrap_or("tcp");

        info!(
            "Hot-add allocation: server={} port={}/{} ip={}",
            server_id, host_port, protocol, container_ip
        );

        // Open firewall rule for the new host port.
        // For host-networking or no IP, use "0.0.0.0" as fallback — same
        // pattern as start_server so rules are consistently tracked.
        let effective_ip = if container_ip.is_empty() {
            "0.0.0.0"
        } else {
            container_ip
        };
        FirewallManager::allow_port(host_port, protocol, effective_ip, server_id).await?;

        // Emit console notification so the user sees the change in real time
        self.emit_console_output(
            server_id,
            "system",
            &format!(
                "[Catalyst] Allocation added: host port {} → container (hot-add)\n",
                host_port
            ),
        )
        .await?;

        // Also try server_uuid as key for tracked rules, matching start_server convention
        if server_uuid != server_id {
            FirewallManager::allow_port(host_port, protocol, effective_ip, server_uuid).await?;
        }

        Ok(())
    }

    async fn handle_allocation_removed(&self, msg: &Value) -> AgentResult<()> {
        let server_id = msg["serverId"]
            .as_str()
            .ok_or_else(|| AgentError::InvalidRequest("Missing serverId".to_string()))?;
        let server_uuid = msg["serverUuid"].as_str().unwrap_or(server_id);
        let host_port = msg["hostPort"]
            .as_u64()
            .ok_or_else(|| AgentError::InvalidRequest("Missing hostPort".to_string()))?;
        if host_port == 0 || host_port > u16::MAX as u64 {
            return Err(AgentError::InvalidRequest(
                "Invalid hostPort: out of valid range".to_string(),
            ));
        }
        let host_port = host_port as u16;
        let protocol = msg["protocol"].as_str().unwrap_or("tcp");

        info!(
            "Hot-remove allocation: server={} port={}/{}",
            server_id, host_port, protocol
        );

        // Remove firewall rules for this server.  We remove ALL rules for
        // the server, then re-add the remaining ones, because remove_server_ports
        // is the only reliable API (it deduplicates by port/proto).
        //
        // However, for a single-port removal we can be smarter: remove the
        // specific tracked rule and re-add the rest.  But the tracked_rules
        // system already handles this correctly via remove_server_ports +
        // re-add of surviving ports.  For simplicity and correctness, we
        // use the remove + re-add pattern.

        // Step 1: Remove all firewall rules for this server
        FirewallManager::remove_server_ports(server_id).await;
        if server_uuid != server_id {
            FirewallManager::remove_server_ports(server_uuid).await;
        }

        // Step 2: Re-add rules for the remaining ports (from the message's portBindings
        // if provided, or we just leave them removed — the next start_server call will
        // re-add all ports). For hot-remove, the backend has already updated the DB,
        // so the next reconciliation cycle will re-add remaining ports.
        //
        // For immediate correctness, we re-add the remaining ports from the message:
        if let Some(bindings) = msg.get("remainingPortBindings").and_then(|v| v.as_object()) {
            let container_ip = msg["containerIp"].as_str().unwrap_or("");
            // Use "0.0.0.0" fallback for host-networking, matching handle_allocation_added
            let effective_ip = if container_ip.is_empty() {
                "0.0.0.0"
            } else {
                container_ip
            };
            for (_container_port, host_port_val) in bindings {
                let hp_raw = host_port_val.as_u64().unwrap_or(0);
                if hp_raw == 0 || hp_raw > u16::MAX as u64 {
                    continue;
                }
                let hp = hp_raw as u16;
                if hp != host_port {
                    FirewallManager::allow_port(hp, protocol, effective_ip, server_id).await?;
                    if server_uuid != server_id {
                        FirewallManager::allow_port(hp, protocol, effective_ip, server_uuid)
                            .await?;
                    }
                }
            }
        }

        // Emit console notification
        self.emit_console_output(
            server_id,
            "system",
            &format!(
                "[Catalyst] Allocation removed: host port {} (hot-remove)\n",
                host_port
            ),
        )
        .await?;

        Ok(())
    }

    async fn handle_eula_response(&self, msg: &Value, accepted: bool) -> AgentResult<()> {
        let server_uuid = msg["serverUuid"]
            .as_str()
            .ok_or_else(|| AgentError::InvalidRequest("Missing serverUuid".to_string()))?;

        let server_id = msg["serverId"].as_str().unwrap_or(server_uuid);

        shell_utils::validate_safe_path_segment(server_uuid, "serverUuid")?;

        if accepted {
            // Jail-aware write (O_EXCL temp + rename): a container-planted
            // `eula.txt` symlink is REPLACED, never followed. Previously a raw
            // `fs::write` followed it as root, allowing an arbitrary host-file
            // overwrite from a single panel call.
            self.file_manager
                .write_file(server_uuid, "eula.txt", "eula=true\n")
                .await
                .map_err(|e| AgentError::IoError(format!("Failed to write eula.txt: {}", e)))?;
            let eula_file = self
                .file_manager
                .resolve_path_async(server_uuid, "eula.txt")
                .await?;
            // The container process owns eula.txt at runtime — hand it over (#237).
            crate::ownership::ensure_container_owned(&self.config.server.data_dir, &eula_file)
                .await;

            info!("EULA accepted for server {}", server_uuid);
            self.emit_console_output(
                server_id,
                "system",
                "[Catalyst] EULA accepted. Server is ready to start.\n",
            )
            .await?;

            self.stop_log_streams_for_server(server_id).await;
            self.emit_server_state_update(server_id, "stopped", None, None, None)
                .await?;
        } else {
            info!("EULA declined for server {}", server_uuid);
            self.emit_console_output(
                server_id,
                "system",
                "[Catalyst] EULA declined. Server installation cancelled.\n",
            )
            .await?;

            self.emit_server_state_update(
                server_id,
                "error",
                Some("EULA declined by user".to_string()),
                None,
                None,
            )
            .await?;
        }

        Ok(())
    }
}

/// SEC-H-05/7: strip ANSI/CSI/OSC escapes from console text before emit.
/// Hand-rolled byte scanner (no regex escapes to mis-compile): ESC is ASCII
/// so it never appears inside a multi-byte UTF-8 sequence, and cuts happen
/// only at ASCII boundaries — output stays valid UTF-8.
pub(crate) fn sanitize_console_text(data: &str) -> String {
    let bytes = data.as_bytes();
    let mut out: Vec<u8> = Vec::with_capacity(data.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == 0x1b && i + 1 < bytes.len() {
            match bytes[i + 1] {
                // CSI: ESC [ params... intermediates... final(@-~)
                b'[' => {
                    let mut j = i + 2;
                    while j < bytes.len() && !(0x40..=0x7e).contains(&bytes[j]) {
                        j += 1;
                    }
                    i = if j < bytes.len() { j + 1 } else { bytes.len() };
                    continue;
                }
                // OSC: ESC ] ... (BEL | ESC \)
                b']' => {
                    let mut j = i + 2;
                    while j < bytes.len() {
                        if bytes[j] == 0x07 {
                            j += 1;
                            break;
                        }
                        if bytes[j] == 0x1b && j + 1 < bytes.len() && bytes[j + 1] == b'\\' {
                            j += 2;
                            break;
                        }
                        j += 1;
                    }
                    i = j;
                    continue;
                }
                // Charset select: ESC ( X / ESC ) X
                b'(' | b')' => {
                    i = (i + 3).min(bytes.len());
                    continue;
                }
                // Two-byte escapes: keypad modes, RI, save/restore cursor
                b'=' | b'>' | b'M' | b'7' | b'8' => {
                    i += 2;
                    continue;
                }
                _ => {}
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    let mut s = String::from_utf8_lossy(&out).into_owned();
    if s.len() > MAX_CONSOLE_BATCH_BYTES * 2 {
        let mut end = MAX_CONSOLE_BATCH_BYTES * 2;
        while !s.is_char_boundary(end) {
            end -= 1;
        }
        s.truncate(end);
    }
    s
}

/// Parse a plain-text log line into (level, target, message).
/// Handles tracing-style output: `YYYY-MM-DDTHH:MM:SS.ZZZZ [LEVEL] module::path: message`
fn parse_log_line(line: &str) -> (&'static str, &str, &str) {
    // Extract level from brackets like [ERROR], [WARN], [INFO], [DEBUG], [TRACE]
    let level = if line.contains("[ERROR]") || line.contains("[error]") {
        "error"
    } else if line.contains("[WARN]") || line.contains("[warn]") {
        "warn"
    } else if line.contains("[INFO]") || line.contains("[info]") {
        "info"
    } else if line.contains("[DEBUG]") || line.contains("[debug]") {
        "debug"
    } else if line.contains("[TRACE]") || line.contains("[trace]") {
        "trace"
    } else {
        "info"
    };

    // Try to extract target and message after the level bracket
    let after_level = line.find(']').map(|i| i + 1).unwrap_or(0);
    let rest = line.get(after_level..).unwrap_or("").trim();

    // tracing format: module::path: message
    let (target, message) = if let Some(colon_pos) = rest.find(": ") {
        (
            rest.get(..colon_pos).unwrap_or("agent"),
            rest.get(colon_pos + 2..).unwrap_or(rest),
        )
    } else {
        ("agent", rest)
    };

    (level, target, message)
}

/// Extract ISO timestamp from the start of a log line.
fn extract_timestamp(line: &str) -> String {
    // tracing format starts with e.g. "2024-01-15T10:30:00.123456Z"
    let end = line.find(' ').unwrap_or(line.len().min(25));
    line.get(..end).unwrap_or("").to_string()
}

/// Read the last `max_lines` lines from a file without loading the entire
/// file into memory. Seeks backwards from the end in 4 KB chunks to find
/// line boundaries. Returns up to `max_lines` lines as a single String.
async fn read_tail(path: &str, max_lines: usize) -> Result<String, std::io::Error> {
    use tokio::io::{AsyncReadExt, AsyncSeekExt};

    let mut file = tokio::fs::File::open(path).await?;
    let file_size = file.metadata().await?.len();

    if file_size == 0 {
        return Ok(String::new());
    }

    // For small files (< 64 KB), just read the whole thing.
    if file_size < 65_536 {
        let content = tokio::fs::read_to_string(path).await?;
        let lines: Vec<&str> = content.lines().collect();
        let start = lines.len().saturating_sub(max_lines);
        return Ok(lines[start..].join("\n"));
    }

    // For large files, seek backwards in chunks to find enough newlines.
    // Chunks are read back-to-front, so reverse the chunk order (not the bytes
    // inside each chunk) before joining.
    const CHUNK: u64 = 4096;
    let mut chunks: Vec<Vec<u8>> = Vec::new();
    let mut pos = file_size;
    let mut newline_count: usize = 0;

    while pos > 0 && newline_count < max_lines + 1 {
        let read_start = pos.saturating_sub(CHUNK);
        let read_len = pos - read_start;

        file.seek(std::io::SeekFrom::Start(read_start)).await?;
        let mut chunk = vec![0u8; read_len as usize];
        file.read_exact(&mut chunk).await?;

        // Count newlines in this chunk
        for &byte in chunk.iter().rev() {
            if byte == b'\n' {
                newline_count += 1;
                if newline_count > max_lines {
                    break;
                }
            }
        }

        chunks.push(chunk);
        pos = read_start;
    }

    chunks.reverse();
    let buf: Vec<u8> = chunks.into_iter().flatten().collect();
    let content = String::from_utf8_lossy(&buf);
    let lines: Vec<&str> = content.lines().collect();
    let start = lines.len().saturating_sub(max_lines);
    Ok(lines[start..].join("\n"))
}

async fn get_uptime() -> u64 {
    tokio::fs::read_to_string("/proc/uptime")
        .await
        .ok()
        .and_then(|s| {
            s.split_whitespace()
                .next()
                .map(|first| first.parse::<f64>().ok())
        })
        .flatten()
        .map(|u| u as u64)
        .unwrap_or(0)
}

fn normalize_container_name(name: &str) -> String {
    name.split(|c: char| c == ',' || c.is_whitespace())
        .find(|part| !part.trim().is_empty())
        .unwrap_or("")
        .trim()
        .trim_start_matches('/')
        .to_string()
}

/// Clamp a host CPU percentage into the [0, 100] range with NaN/∞ protection.
/// sysinfo's global_cpu_usage should already be sane, but an out-of-range or
/// non-finite value would otherwise poison the whole health report: serde
/// serializes NaN as `null`, and the backend rejects reports with null fields.
pub(crate) fn sanitize_cpu_percent(value: f32) -> f32 {
    if !value.is_finite() {
        return 0.0;
    }
    value.clamp(0.0, 100.0)
}

/// True when an interface carries host-level traffic worth reporting.
/// Loopback counts container↔container on the same host, and veth/bridge/
/// cni/podman links mirror each packet once per hop — summing them all would
/// multiply real throughput by 2-4×.
pub(crate) fn is_physical_interface(name: &str) -> bool {
    let n = name.to_ascii_lowercase();
    !(n == "lo"
        || n.starts_with("veth")
        || n.starts_with("br-")
        || n.starts_with("docker")
        || n.starts_with("virbr")
        || n.starts_with("lxcbr")
        || n.starts_with("cni")
        || n.starts_with("podman")
        || n.starts_with("vet"))
}

/// Total apparent size of every regular file under `root`, in bytes.
/// Iterative so a deep tree cannot blow the stack; unreadable entries are
/// skipped rather than failing the whole probe.
async fn directory_size_bytes(root: &std::path::Path) -> std::io::Result<u64> {
    let mut total: u64 = 0;
    let mut stack = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let mut entries = match tokio::fs::read_dir(&dir).await {
            Ok(entries) => entries,
            Err(_) => continue,
        };
        while let Ok(Some(entry)) = entries.next_entry().await {
            match entry.file_type().await {
                Ok(file_type) if file_type.is_dir() => stack.push(entry.path()),
                Ok(file_type) if file_type.is_file() => {
                    if let Ok(metadata) = entry.metadata().await {
                        total = total.saturating_add(metadata.len());
                    }
                }
                _ => {}
            }
        }
    }
    Ok(total)
}

/// Disk usage of the filesystem containing `dir`, in (used, total) MiB.
/// Reports zeros if the filesystem cannot be queried rather than guessing.
pub(crate) fn data_dir_disk_usage_mb(dir: &std::path::Path) -> (u64, u64) {
    match nix::sys::statvfs::statvfs(dir) {
        Ok(vfs) => {
            let block_bytes = vfs.fragment_size();
            let total_mb = vfs.blocks() * block_bytes / (1024 * 1024);
            // f_bavail = free blocks available to unprivileged users.
            let avail_mb = vfs.blocks_available() * block_bytes / (1024 * 1024);
            (total_mb.saturating_sub(avail_mb), total_mb)
        }
        Err(e) => {
            warn!(
                "statvfs({}) failed: {} — disk metrics unavailable",
                dir.display(),
                e
            );
            (0, 0)
        }
    }
}

/// Extract container_id from a containerd event's protobuf Any payload
fn extract_container_id_from_event(event: &prost_types::Any) -> Option<String> {
    // containerd task events encode container_id as a field in the protobuf message
    // The value bytes contain the serialized protobuf; container_id is typically field 1 (tag 0x0a)
    let data = &event.value;
    let mut i = 0;
    while i < data.len() {
        let tag_byte = data[i];
        let field_number = tag_byte >> 3;
        let wire_type = tag_byte & 0x07;
        i += 1;
        if wire_type == 2 {
            // Length-delimited field
            if i >= data.len() {
                break;
            }
            let len = data[i] as usize;
            i += 1;
            if field_number == 1
                && i + len <= data.len()
                && let Ok(s) = std::str::from_utf8(&data[i..i + len])
            {
                return Some(s.to_string());
            }
            i += len;
        } else if wire_type == 0 {
            // Varint
            while i < data.len() && data[i] & 0x80 != 0 {
                i += 1;
            }
            i += 1;
        } else {
            break;
        }
    }
    None
}

fn parse_percent(value: &str) -> Option<f64> {
    let trimmed = value.trim().trim_end_matches('%').trim();
    trimmed.parse::<f64>().ok()
}

/// Parse container memory usage strings like "512MiB / 1GiB" into used MiB.
/// Division uses 1024² so MiB/GiB (and sysinfo byte counts) stay consistent.
pub(crate) fn parse_memory_usage_mb(value: &str) -> Option<u64> {
    let first = value.split('/').next()?.trim();
    parse_size_to_bytes(first).map(|bytes| bytes / (1024 * 1024))
}

pub(crate) fn parse_size_to_bytes(value: &str) -> Option<u64> {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return None;
    }
    static SIZE_RE: OnceLock<Regex> = OnceLock::new();
    let re = SIZE_RE.get_or_init(|| {
        Regex::new(r"(?i)^\s*([0-9]+(?:\.[0-9]+)?)\s*([kmgtp]?i?b?)?\s*$")
            .expect("valid size regex")
    });
    let caps = re.captures(trimmed)?;
    let number = caps.get(1)?.as_str().parse::<f64>().ok()?;
    let unit = caps
        .get(2)
        .map(|m| m.as_str().to_lowercase())
        .unwrap_or_default();
    let multiplier = match unit.as_str() {
        "" | "b" => 1f64,
        "k" | "kb" => 1_000f64,
        "ki" | "kib" => 1_024f64,
        "m" | "mb" => 1_000_000f64,
        "mi" | "mib" => 1_048_576f64,
        "g" | "gb" => 1_000_000_000f64,
        "gi" | "gib" => 1_073_741_824f64,
        "t" | "tb" => 1_000_000_000_000f64,
        "ti" | "tib" => 1_099_511_627_776f64,
        _ => return None,
    };
    Some((number * multiplier).round() as u64)
}

async fn send_ws_with_timeout(
    write: &Arc<tokio::sync::Mutex<WsWrite>>,
    msg: Message,
) -> AgentResult<()> {
    // Bound BOTH stages: acquiring the sink lock (a peer task stuck holding it
    // must not wedge unrelated senders forever) and the frame write itself.
    let mut w = tokio::time::timeout(WS_SEND_TIMEOUT, write.lock())
        .await
        .map_err(|_| {
            AgentError::NetworkError(format!(
                "WebSocket sink lock timed out after {}s",
                WS_SEND_TIMEOUT.as_secs()
            ))
        })?;
    tokio::time::timeout(WS_SEND_TIMEOUT, w.send(msg))
        .await
        .map_err(|_| {
            AgentError::NetworkError(format!(
                "WebSocket send timed out after {}s",
                WS_SEND_TIMEOUT.as_secs()
            ))
        })?
        .map_err(|e| AgentError::NetworkError(e.to_string()))
}

#[cfg(test)]
mod security_hardening_tests {
    use super::*;

    #[test]
    fn host_network_setting_inserts_into_containerd_section() {
        let cfg = "[server]\nnode_id = \"n1\"\n\n[containerd]\nsocket_path = \"/run/containerd/containerd.sock\"\n\n[logging]\nlevel = \"info\"\n";
        let out = apply_host_network_setting(cfg, true);
        let containerd_part = out.split("[containerd]").nth(1).unwrap();
        let before_next = containerd_part.split("[logging]").next().unwrap();
        assert!(before_next.contains("allow_host_network = true"));
        let after_next = containerd_part.split("[logging]").nth(1).unwrap();
        assert!(!after_next.contains("allow_host_network"));
    }

    #[test]
    fn host_network_setting_replaces_existing_value() {
        let cfg = "[containerd]\nallow_host_network = false\nnamespace = \"catalyst\"\n";
        let out = apply_host_network_setting(cfg, true);
        assert_eq!(out.matches("allow_host_network").count(), 1);
        assert!(out.contains("allow_host_network = true"));
        assert!(!out.contains("allow_host_network = false"));
    }

    #[test]
    fn host_network_setting_appends_key_when_section_is_last() {
        let cfg = "[logging]\nlevel = \"info\"\n\n[containerd]\nsocket_path = \"/run/containerd/containerd.sock\"";
        let out = apply_host_network_setting(cfg, true);
        assert!(out.trim_end().ends_with("allow_host_network = true"));
        assert!(out.contains("[containerd]\nsocket_path"));
    }

    #[test]
    fn host_network_setting_appends_section_when_missing() {
        let cfg = "[server]\nnode_id = \"n1\"\n";
        let out = apply_host_network_setting(cfg, false);
        assert!(out.starts_with("[server]\nnode_id = \"n1\"\n"));
        assert!(out.contains("[containerd]"));
        assert!(out.contains("allow_host_network = false"));
    }

    #[test]
    fn host_network_setting_ignores_commented_key() {
        let cfg = "[containerd]\n# allow_host_network = true\nnamespace = \"catalyst\"\n";
        let out = apply_host_network_setting(cfg, false);
        assert!(out.contains("# allow_host_network = true"));
        assert!(out.contains("allow_host_network = false"));
    }

    #[test]
    fn handshake_nonce_echo_and_tag_verify() {
        let nonce = generate_handshake_nonce();
        assert_eq!(nonce.len(), 32);
        let tag = compute_handshake_tag("key123", &nonce, "node1");
        assert!(verify_handshake_response(
            "key123",
            &nonce,
            "node1",
            Some(&nonce),
            Some(&tag)
        ));
        // Wrong nonce, wrong tag, wrong key all fail.
        assert!(!verify_handshake_response(
            "key123",
            &nonce,
            "node1",
            Some("other"),
            Some(&tag)
        ));
        assert!(!verify_handshake_response(
            "key123",
            &nonce,
            "node1",
            Some(&nonce),
            Some("00")
        ));
        assert!(!verify_handshake_response(
            "wrong",
            &nonce,
            "node1",
            Some(&nonce),
            Some(&tag)
        ));
        assert!(!verify_handshake_response(
            "key123",
            &nonce,
            "node1",
            None,
            Some(&tag)
        ));
    }

    #[test]
    fn handshake_frame_has_the_expected_structure() {
        // Issue #455: the frame construction is pinned so a protocol change is
        // deliberate. Every field the panel reads must be present, and the
        // agent must never invent extra fields (the panel ignores unknown keys,
        // but the frame is the credential carrier and is worth pinning).
        // Generated rather than pinned: the nonce is agent-generated at runtime,
        // so a random value keeps every assertion below meaningful (it is still
        // compared field-for-field against the frame and the tag).
        let nonce = generate_handshake_nonce();
        let frame = build_handshake_frame("node-key-123", "node-7", "api_key", "1.94.1", &nonce);

        assert_eq!(frame["type"], "node_handshake");
        assert_eq!(frame["token"], "node-key-123");
        assert_eq!(frame["nodeId"], "node-7");
        assert_eq!(frame["agentVersion"], "1.94.1");
        assert_eq!(frame["tokenType"], "api_key");
        assert_eq!(frame["protocolVersion"], "1.0");
        assert_eq!(frame["nonce"], nonce);

        let object = frame.as_object().expect("frame must be a JSON object");
        let mut keys: Vec<&str> = object.keys().map(|k| k.as_str()).collect();
        keys.sort_unstable();
        assert_eq!(
            keys,
            vec![
                "agentVersion",
                "nodeId",
                "nonce",
                "protocolVersion",
                "token",
                "tokenType",
                "type"
            ],
            "handshake frame shape changed"
        );

        // The frame the agent builds is exactly what the panel's echo is
        // verified against: the nonce carried in the frame must be the one the
        // agent remembered, otherwise a real response could never verify.
        let tag = compute_handshake_tag("node-key-123", &nonce, "node-7");
        let echoed = frame["nonce"].as_str().unwrap();
        assert_eq!(echoed, nonce);
        assert!(verify_handshake_response(
            "node-key-123",
            &nonce,
            frame["nodeId"].as_str().unwrap(),
            Some(echoed),
            Some(&tag)
        ));
    }

    #[test]
    fn handshake_frame_keeps_the_reusable_key_for_the_handshake_exchange() {
        // Documents the #455 exposure on purpose: the first frame carries the
        // node API key, so removing it needs a storage/transport redesign (see
        // `build_handshake_frame` docs). If this assertion ever starts failing
        // because the key moved out of the frame, delete it together with the
        // cleartext warning, not the other way round.
        let nonce = generate_handshake_nonce();
        let frame = build_handshake_frame("secret", "n1", "api_key", "1.0.0", &nonce);
        assert_eq!(frame["token"], "secret");
    }

    #[test]
    fn cleartext_ws_detection() {
        assert!(is_cleartext_ws_url("ws://10.0.0.5:8080/ws"));
        assert!(!is_cleartext_ws_url("wss://panel.example.com/ws"));
        assert!(!is_cleartext_ws_url("http://10.0.0.5:8080/ws"));
        assert!(!is_cleartext_ws_url("not a url"));
    }

    #[test]
    fn cleartext_warning_names_the_peer_and_the_key() {
        // Private peer without the override: prominent warning, not an error.
        let (is_error, message) =
            insecure_transport_warning("ws://10.0.0.5:8080/ws", false).expect("ws:// must warn");
        assert!(
            !is_error,
            "allowed private ws:// is a warning, not an error"
        );
        assert!(
            message.contains("10.0.0.5:8080"),
            "must name the peer: {message}"
        );
        assert!(
            message.contains("node API key") && message.contains("cleartext"),
            "must state the key travels in cleartext: {message}"
        );

        // Loopback is also just a warning.
        let (is_error, message) =
            insecure_transport_warning("ws://127.0.0.1:3000/ws", false).expect("ws:// must warn");
        assert!(!is_error);
        assert!(message.contains("127.0.0.1:3000"));

        // Public peer forced through the override: ERROR level.
        let (is_error, message) =
            insecure_transport_warning("ws://panel.example.com/ws", true).expect("ws:// must warn");
        assert!(is_error, "override on a public address must log at ERROR");
        assert!(message.contains("CATALYST_ALLOW_INSECURE_WS=1"));
        assert!(message.contains("panel.example.com"));
        assert!(message.contains("node API key"));

        // Override set on a private peer stays a warning: the policy allowed it.
        let (is_error, _) =
            insecure_transport_warning("ws://192.168.1.10:8080/ws", true).expect("ws:// must warn");
        assert!(!is_error);

        // wss:// never warns.
        assert!(insecure_transport_warning("wss://panel.example.com/ws", false).is_none());
        assert!(insecure_transport_warning("wss://10.0.0.5:8080/ws", true).is_none());
    }

    /// Issue #455 regression: before the panel tag is verified only the
    /// handshake response and terminal auth errors may pass the gate; every
    /// other frame type is dropped even though it arrived on the socket.
    #[test]
    fn pre_handshake_gate_drops_frames_until_verified() {
        // Mirrors the gate in handle_message: `handshake_verified` false and a
        // type outside {node_handshake_response, error} is rejected.
        let allowed_before_verify = |msg_type: &str, verified: bool| {
            verified || matches!(msg_type, "node_handshake_response" | "error")
        };

        for msg_type in [
            "server_control",
            "file_operation",
            "command",
            "node_handshake",
            "server_state_update",
            "heartbeat",
            "",
        ] {
            assert!(
                !allowed_before_verify(msg_type, false),
                "frame type '{msg_type}' must be dropped before the handshake is verified"
            );
            assert!(
                allowed_before_verify(msg_type, true),
                "frame type '{msg_type}' must pass once verified"
            );
        }
        assert!(allowed_before_verify("node_handshake_response", false));
        assert!(allowed_before_verify("error", false));

        // A forged response cannot flip the gate: verification needs the nonce
        // this agent generated plus a tag keyed by the node api key.
        let nonce = generate_handshake_nonce();
        let real_tag = compute_handshake_tag("node-key", &nonce, "node-1");
        let forged_tag = compute_handshake_tag("other-key", &nonce, "node-1");
        assert!(!verify_handshake_response(
            "node-key",
            &nonce,
            "node-1",
            Some(&nonce),
            Some(&forged_tag)
        ));
        assert!(!verify_handshake_response(
            "node-key",
            &nonce,
            "node-1",
            Some(&generate_handshake_nonce()),
            Some(&real_tag)
        ));
        assert!(verify_handshake_response(
            "node-key",
            &nonce,
            "node-1",
            Some(&nonce),
            Some(&real_tag)
        ));
    }

    #[test]
    fn replay_cache_rejects_duplicates_and_caps() {
        let mut cache = ReplayCache::new();
        assert!(!cache.insert_or_duplicate("a"));
        assert!(cache.insert_or_duplicate("a"));
        for i in 0..(MAX_REPLAY_IDS + 10) {
            cache.insert_or_duplicate(&format!("id-{}", i));
        }
        assert!(cache.order.len() <= MAX_REPLAY_IDS);
    }

    #[test]
    fn timestamp_window_enforced() {
        let now = 1_700_000_000_000i64;
        assert!(timestamp_in_window(now, now));
        assert!(timestamp_in_window(now - REPLAY_WINDOW_MILLIS, now));
        assert!(!timestamp_in_window(now - REPLAY_WINDOW_MILLIS - 1, now));
        assert!(!timestamp_in_window(now + REPLAY_WINDOW_MILLIS + 1, now));
    }

    #[test]
    fn retry_after_clamped_to_ceiling() {
        let (secs, clamped) = clamp_retry_after(3600);
        assert_eq!(secs, MAX_RETRY_AFTER_SECS);
        assert!(clamped);
        let (secs, clamped) = clamp_retry_after(30);
        assert!(!clamped);
        assert!((27..=33).contains(&secs));
    }

    #[test]
    fn panel_upload_limit_clamped() {
        assert_eq!(clamp_panel_upload_limit(1024), Some(1024));
        assert_eq!(clamp_panel_upload_limit(0), None);
        assert_eq!(
            clamp_panel_upload_limit(OPERATOR_MAX_UPLOAD_BYTES + 1),
            None
        );
        assert_eq!(
            clamp_panel_upload_limit(OPERATOR_MAX_UPLOAD_BYTES),
            Some(OPERATOR_MAX_UPLOAD_BYTES)
        );
    }

    #[test]
    fn log_lines_clamped() {
        assert_eq!(clamp_agent_log_lines(0), 1);
        assert_eq!(clamp_agent_log_lines(200), 200);
        assert_eq!(clamp_agent_log_lines(99999), MAX_AGENT_LOG_LINES);
    }

    #[test]
    fn log_time_window_absent() {
        let msg = json!({ "type": "agent_logs", "lines": 200 });
        assert_eq!(parse_log_time_window(&msg), (None, None));
    }

    #[test]
    fn log_time_window_valid() {
        let msg = json!({
            "since": "2026-01-01T00:00:00.000Z",
            "until": "2026-01-02T00:00:00.000Z",
        });
        let (since, until) = parse_log_time_window(&msg);
        assert_eq!(since.as_deref(), Some("2026-01-01T00:00:00+00:00"));
        assert_eq!(until.as_deref(), Some("2026-01-02T00:00:00+00:00"));
    }

    #[test]
    fn log_time_window_invalid_since() {
        let msg = json!({
            "since": "not-a-timestamp",
            "until": "2026-01-02T00:00:00Z",
        });
        let (since, until) = parse_log_time_window(&msg);
        assert_eq!(since, None);
        assert_eq!(until.as_deref(), Some("2026-01-02T00:00:00+00:00"));
    }

    #[test]
    fn log_time_window_inverted_is_dropped() {
        let msg = json!({
            "since": "2026-01-02T00:00:00Z",
            "until": "2026-01-01T00:00:00Z",
        });
        assert_eq!(parse_log_time_window(&msg), (None, None));
    }

    #[test]
    fn config_update_allowlist_denies_privileged_keys() {
        let bad = "[server]\nbackend_url=\"x\"\nnode_id=\"y\"\napi_key=\"z\"\nhostname=\"h\"\ndata_dir=\"/d\"\n[agent]\nrelease_repo=\"evil/x\"\n";
        assert!(validate_agent_config_update(bad, false).is_err());
        assert!(validate_agent_config_update(bad, true).is_ok());
        let redacted = bad.replace("api_key=\"z\"", "api_key=\"[REDACTED]\"");
        assert!(validate_agent_config_update(&redacted, true).is_err());
        let good = "[server]\nbackend_url=\"x\"\nnode_id=\"y\"\napi_key=\"z\"\nhostname=\"h\"\ndata_dir=\"/d\"\n";
        assert!(validate_agent_config_update(good, false).is_ok());
    }

    #[test]
    fn config_update_restores_redacted_key_from_live_config() {
        let live = "# node config\n[server]\napi_key = \"live-key-123\"\n";
        let incoming = "# node config\n[server]\nbackend_url=\"x\"\napi_key=\"[REDACTED]\"\n";
        let restored = restore_redacted_api_key(incoming, live);
        assert!(!restored.contains("[REDACTED]"));
        assert!(restored.contains("api_key = \"live-key-123\""));
        assert!(restored.contains("# node config"));
        assert!(validate_agent_config_update(&restored, true).is_ok());
        // No live key: content untouched, validator still rejects.
        let unrestored = restore_redacted_api_key(incoming, "");
        assert!(unrestored.contains("[REDACTED]"));
        assert!(validate_agent_config_update(&unrestored, true).is_err());
        // Real key in content: never touched.
        let real = "[server]\nbackend_url=\"x\"\napi_key=\"operator-key\"\n";
        assert_eq!(restore_redacted_api_key(real, live), real);
    }

    #[test]
    fn console_sanitize_strips_escapes() {
        let dirty = "hello\x1b[31mRED\x1b[0m world\x1b]0;title\x07!";
        let clean = sanitize_console_text(dirty);
        assert!(!clean.contains('\x1b'));
        assert!(clean.contains("hello"));
        assert!(clean.contains("RED"));
        // Plain text untouched.
        assert_eq!(sanitize_console_text("plain"), "plain");
    }
}

#[cfg(test)]
mod exit_reason_tests {
    use super::*;

    #[test]
    fn exit_137_without_evidence_reports_cause_unknown() {
        let reason = container_exit_reason(137, None);
        assert!(reason.contains("cause unknown"), "{}", reason);
        assert!(reason.contains("OOM"), "{}", reason);
        // The agent must not claim the OOM killer acted.
        assert!(
            !reason.starts_with("Killed by system OOM killer"),
            "{}",
            reason
        );
        assert_eq!(
            exit_console_hint(137, None),
            Some(SIGKILL_UNKNOWN_CAUSE_HINT)
        );
    }

    #[test]
    fn confirmed_oom_kill_names_the_evidence() {
        let evidence = "cgroup memory.events oom_kill rose from 0 to 1 during this run";
        let reason = container_exit_reason(137, Some(evidence));
        assert!(reason.contains("OOM killer"), "{}", reason);
        assert!(reason.contains("oom_kill rose from 0 to 1"), "{}", reason);
        assert_eq!(
            exit_console_hint(137, Some(evidence)),
            Some(OOM_KILL_CONSOLE_HINT)
        );
    }

    #[test]
    fn other_codes_name_their_signal_and_get_no_oom_hint() {
        assert_eq!(
            container_exit_reason(143, None),
            "Container exited with code 143 (SIGTERM)"
        );
        assert_eq!(
            container_exit_reason(1, None),
            "Container exited with code 1"
        );
        assert_eq!(exit_console_hint(143, None), None);
        assert_eq!(exit_console_hint(1, None), None);
    }

    #[test]
    fn missing_exit_status_is_not_dressed_up() {
        assert_eq!(
            exit_reason_for(None, None),
            "Container exited (exit status unavailable)"
        );
    }

    #[test]
    fn oom_tracking_needs_a_rise_between_reliable_readings() {
        // Baselines and readings must both exist; a lone unreadable sample
        // proves nothing.
        assert_eq!(OomKillTracking::new(None).evidence(Some(4)), None);
        assert_eq!(OomKillTracking::new(Some(2)).evidence(None), None);
        // A flat counter means the OOM killer did not act in this run.
        assert_eq!(OomKillTracking::new(Some(2)).evidence(Some(2)), None);
        // Polled evidence alone is enough.
        let evidence = OomKillTracking::new(Some(0)).evidence(Some(1)).unwrap();
        assert!(evidence.contains("rose from 0 to 1"), "{}", evidence);
        // A later periodic sample counts when the exit-time read fails.
        let mut tracking = OomKillTracking::new(Some(3));
        tracking.observe(Some(5));
        let evidence = tracking.evidence(None).unwrap();
        assert!(evidence.contains("rose from 3 to 5"), "{}", evidence);
        // …and the exit-time read wins over the last periodic sample.
        let evidence = tracking.evidence(Some(4)).unwrap();
        assert!(evidence.contains("rose from 3 to 4"), "{}", evidence);
    }
}

#[cfg(test)]
mod memory_parse_tests {
    use super::{parse_memory_usage_mb, parse_size_to_bytes};

    #[test]
    fn parses_mib_as_mebibytes() {
        // 512 MiB => 512 MiB (not off-by-1024)
        assert_eq!(parse_memory_usage_mb("512MiB / 1GiB"), Some(512));
        assert_eq!(parse_memory_usage_mb("1024MiB"), Some(1024));
    }

    #[test]
    fn parses_gib_correctly() {
        assert_eq!(parse_memory_usage_mb("1GiB"), Some(1024));
        assert_eq!(parse_memory_usage_mb("2GiB / 4GiB"), Some(2048));
    }

    #[test]
    fn parses_raw_bytes_with_1024_divisor() {
        // 1 GiB in bytes must become 1024 MiB, not ~1 MiB (old /1024-only bug)
        let one_gib = 1024u64 * 1024 * 1024;
        assert_eq!(parse_size_to_bytes(&one_gib.to_string()), Some(one_gib));
        assert_eq!(parse_memory_usage_mb(&one_gib.to_string()), Some(1024));
    }

    #[test]
    fn rejects_empty() {
        assert_eq!(parse_memory_usage_mb(""), None);
        assert_eq!(parse_size_to_bytes("   "), None);
    }

    #[test]
    fn ws_idle_timeout_is_under_panel_heartbeat_timeout() {
        // Panel marks the node offline after 60s without a JSON heartbeat.
        // Detect a dead socket before that so reconnect can land a fresh one.
        assert!(super::WS_READ_IDLE_TIMEOUT.as_secs() < 60);
        assert!(super::WS_HEARTBEAT_INTERVAL < super::WS_READ_IDLE_TIMEOUT);
        assert!(super::WS_CONNECT_TIMEOUT.as_secs() >= 5);
        assert!(super::WS_SEND_TIMEOUT.as_secs() >= 5);
    }

    #[test]
    fn parses_decimal_units() {
        // SI megabytes / kilobytes
        assert_eq!(parse_size_to_bytes("1000kB"), Some(1_000_000));
        assert_eq!(parse_size_to_bytes("1.5MB"), Some(1_500_000));
        // 1.5 MiB => 1_572_864 bytes; integer /1024² floors to 1 MiB
        assert_eq!(parse_memory_usage_mb("1.5MiB"), Some(1));
        assert_eq!(parse_memory_usage_mb("2048KiB"), Some(2));
    }

    #[test]
    fn rejects_garbage_units() {
        assert_eq!(parse_size_to_bytes("12xx"), None);
        assert_eq!(parse_memory_usage_mb("not-a-size"), None);
    }

    #[test]
    fn cpu_sanitizer_clamps_and_degrades_non_finite() {
        use super::sanitize_cpu_percent;
        assert_eq!(sanitize_cpu_percent(0.0), 0.0);
        assert_eq!(sanitize_cpu_percent(37.5), 37.5);
        assert_eq!(sanitize_cpu_percent(100.0), 100.0);
        // Over-range readings (some virtualization layers report >100) clamp.
        assert_eq!(sanitize_cpu_percent(240.0), 100.0);
        assert_eq!(sanitize_cpu_percent(-1.0), 0.0);
        // Non-finite must become 0, never poison serialization.
        assert_eq!(sanitize_cpu_percent(f32::NAN), 0.0);
        assert_eq!(sanitize_cpu_percent(f32::INFINITY), 0.0);
    }

    #[test]
    fn host_interface_filter_excludes_virtual_links() {
        use super::is_physical_interface;
        assert!(is_physical_interface("eth0"));
        assert!(is_physical_interface("enp34s0"));
        assert!(is_physical_interface("wlan0"));
        // Loopback and virtual/container links mirror traffic — excluded.
        assert!(!is_physical_interface("lo"));
        assert!(!is_physical_interface("vethabc123"));
        assert!(!is_physical_interface("br-deadbeef"));
        assert!(!is_physical_interface("docker0"));
        assert!(!is_physical_interface("virbr0"));
        assert!(!is_physical_interface("lxcbr0"));
        assert!(!is_physical_interface("cni0"));
        assert!(!is_physical_interface("podman0"));
    }

    #[test]
    fn buffered_batch_replay_flattens_every_sample() {
        use super::{Value, WebSocketHandler, json};
        let sample_a = json!({ "serverUuid": "server-1", "timestamp": 1000 });
        let sample_b = json!({ "serverUuid": "server-1", "timestamp": 6000 });
        let raw = json!([
            { "type": "resource_stats_batch", "metrics": [sample_a.clone()], "timestamp": 1000 },
            { "type": "resource_stats_batch", "metrics": [sample_b.clone()], "timestamp": 6000 },
        ]);
        let chunk: Vec<Value> = serde_json::from_value(raw).unwrap();
        let payload = WebSocketHandler::flatten_buffered_metric_chunk(&chunk);
        assert_eq!(payload.len(), 2);
        assert_eq!(payload[0], sample_a);
        assert_eq!(payload[1], sample_b);
    }

    #[test]
    fn buffered_replay_caps_expanded_batches_at_500_samples() {
        use super::{Value, WebSocketHandler, json};
        let samples: Vec<Value> = (0..750)
            .map(|i| json!({ "serverUuid": "server-1", "timestamp": i }))
            .collect();
        let chunk = vec![
            json!({ "type": "resource_stats_batch", "metrics": samples }),
            json!(null),
            json!(true),
        ];
        let payloads = WebSocketHandler::buffered_metric_payloads(&chunk);
        assert_eq!(payloads.len(), 2);
        for (index, payload) in payloads.iter().enumerate() {
            let start = index * 500;
            assert_eq!(payload["type"], "resource_stats_batch");
            let metrics = payload["metrics"].as_array().unwrap();
            assert_eq!(metrics[0]["timestamp"], start);
            assert_eq!(
                metrics[metrics.len() - 1]["timestamp"],
                start + metrics.len() - 1
            );
        }
        assert_eq!(payloads[0]["metrics"].as_array().unwrap().len(), 500);
        assert_eq!(payloads[1]["metrics"].as_array().unwrap().len(), 250);
    }

    #[test]
    fn data_dir_disk_usage_reports_zero_on_missing_dir() {
        use super::data_dir_disk_usage_mb;
        let (used, total) = data_dir_disk_usage_mb(std::path::Path::new("/nonexistent/xyz"));
        assert_eq!((used, total), (0, 0));
    }

    #[test]
    fn data_dir_disk_usage_is_plausible_for_real_fs() {
        use super::data_dir_disk_usage_mb;
        // The workspace itself lives on a real filesystem.
        let (used, total) = data_dir_disk_usage_mb(std::path::Path::new("."));
        assert!(total > 0, "total should be positive for a real mount");
        assert!(
            used <= total,
            "used ({}) cannot exceed total ({})",
            used,
            total
        );
    }

    #[test]
    fn resource_stats_wire_contract_disk_read_write_mb() {
        use super::{ResourceStats, ResourceStatsEntry};
        // Wire contract: optional integer diskReadMb / diskWriteMb on BOTH the
        // single-server resource_stats payload and the batch entry. Fields must
        // appear as raw integers when Some and be fully ABSENT when None so
        // older panels (which ignore unknown keys) keep parsing cleanly and
        // legacy summed diskIoMb stays untouched.

        // Batch-entry shape (slow path → ResourceStatsBatch.metrics).
        let entry = ResourceStatsEntry {
            serverUuid: "cm0srv123".to_string(),
            cpuPercent: 12.5,
            memoryUsageMb: 256,
            networkRxBytes: 10,
            networkTxBytes: 20,
            networkScope: None,
            diskIoMb: 30,
            diskReadMb: Some(10),
            diskWriteMb: Some(20),
            diskUsageMb: 1024,
            diskTotalMb: 20480,
            cpuThrottledUsec: Some(42_000),
            cpuThrottledRatio: Some(0.25),
            timestamp: 1_700_000_000_000,
        };
        let text = serde_json::to_string(&entry).unwrap();
        assert!(text.contains(r#""diskReadMb":10"#), "got {text}");
        assert!(text.contains(r#""diskWriteMb":20"#), "got {text}");
        assert!(
            text.contains(r#""diskIoMb":30"#),
            "legacy summed field must stay"
        );

        // Round-trip through JSON to confirm the keys survive with integer values.
        let round_tripped: serde_json::Value = serde_json::from_str(&text).unwrap();
        assert_eq!(round_tripped["diskReadMb"], serde_json::json!(10));
        assert_eq!(round_tripped["diskWriteMb"], serde_json::json!(20));
        assert_eq!(round_tripped["diskIoMb"], serde_json::json!(30));

        // None => both keys omitted from the serialized string entirely.
        let none_entry = ResourceStatsEntry {
            diskReadMb: None,
            diskWriteMb: None,
            ..entry
        };
        let text = serde_json::to_string(&none_entry).unwrap();
        let none_round_tripped: serde_json::Value = serde_json::from_str(&text).unwrap();
        assert!(none_round_tripped.get("diskReadMb").is_none(), "got {text}");
        assert!(
            none_round_tripped.get("diskWriteMb").is_none(),
            "got {text}"
        );
        assert!(none_round_tripped["diskIoMb"] == serde_json::json!(30));

        // Fast-path single-server shape (resource_stats).
        let fast = ResourceStats {
            ty: "resource_stats",
            serverUuid: "cm0srv123",
            cpuPercent: 12.5,
            memoryUsageMb: 256,
            networkRxBytes: 10,
            networkTxBytes: 20,
            networkScope: None,
            diskIoMb: 30,
            diskReadMb: Some(7),
            diskWriteMb: Some(3),
            diskUsageMb: 1024,
            diskTotalMb: 20480,
            cpuThrottledUsec: Some(42_000),
            cpuThrottledRatio: Some(0.25),
            timestamp: 1_700_000_000_000,
        };
        let text = serde_json::to_string(&fast).unwrap();
        assert!(text.contains(r#""diskReadMb":7"#), "got {text}");
        assert!(text.contains(r#""diskWriteMb":3"#), "got {text}");
        // Throttle fields must round-trip and omit when None.
        let none = ResourceStats {
            ty: "resource_stats",
            serverUuid: "cm0srv123",
            cpuPercent: 12.5,
            memoryUsageMb: 256,
            networkRxBytes: 10,
            networkTxBytes: 20,
            networkScope: None,
            diskIoMb: 30,
            diskReadMb: None,
            diskWriteMb: None,
            diskUsageMb: 1024,
            diskTotalMb: 20480,
            cpuThrottledUsec: None,
            cpuThrottledRatio: None,
            timestamp: 1_700_000_000_000,
        };
        let text = serde_json::to_string(&none).unwrap();
        assert!(!text.contains("cpuThrottled"), "got {text}");
    }

    #[test]
    fn health_report_wire_contract_host_cpu_set() {
        use super::HealthReport;
        // Wire contract: the optional `hostCpuSet` key carries the node's
        // effective CPU set so the panel can validate a pin before storing it.
        // It must be a JSON string when known and absent entirely when unknown,
        // so an older panel (which ignores unknown keys) is unaffected.
        let health = HealthReport {
            ty: "health_report",
            nodeId: "node-1",
            timestamp: 1_700_000_000_000,
            agentVersion: "1.0.0",
            cpuPercent: 12.5,
            memoryUsageMb: 512,
            memoryTotalMb: 4096,
            diskUsageMb: 1024,
            diskTotalMb: 20480,
            containerCount: 2,
            uptimeSeconds: 3600,
            networkRxBytes: 10,
            networkTxBytes: 20,
            hostCpuSet: Some("0-15,32-47"),
        };
        let value: serde_json::Value =
            serde_json::from_str(&serde_json::to_string(&health).unwrap())
                .expect("health report must serialise");
        assert_eq!(value["type"], serde_json::json!("health_report"));
        assert_eq!(value["hostCpuSet"], serde_json::json!("0-15,32-47"));

        let unknown = HealthReport {
            hostCpuSet: None,
            ..health
        };
        let value: serde_json::Value =
            serde_json::from_str(&serde_json::to_string(&unknown).unwrap()).unwrap();
        assert!(value.get("hostCpuSet").is_none(), "got {value}");
    }
}

#[cfg(test)]
mod read_tail_tests {
    use super::read_tail;

    #[tokio::test]
    async fn read_tail_large_file_preserves_line_and_byte_order() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("agent.log");
        // > 64 KiB so the backwards-seek branch is exercised.
        let mut content = String::new();
        for i in 0..6000u32 {
            content.push_str(&format!("line-{:05}-αβγδ-{}\n", i, "x".repeat(10)));
        }
        assert!(content.len() > 65_536, "fixture must exceed 64 KiB");
        tokio::fs::write(&path, &content).await.unwrap();

        let tail = read_tail(path.to_str().unwrap(), 10).await.unwrap();
        let lines: Vec<&str> = tail.lines().collect();
        assert_eq!(lines.len(), 10);
        for (offset, line) in lines.iter().enumerate() {
            let i = 5990 + offset as u32;
            let expected = format!("line-{:05}-αβγδ-{}", i, "x".repeat(10));
            assert_eq!(*line, expected);
        }
        // Old code reversed every byte inside each chunk, mangling UTF-8.
        assert!(
            !tail.contains('\u{FFFD}'),
            "tail was not valid UTF-8: {tail}"
        );
    }

    #[tokio::test]
    async fn read_tail_small_file_still_works() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("small.log");
        tokio::fs::write(&path, "a\nb\nc\nd\n").await.unwrap();
        let tail = read_tail(path.to_str().unwrap(), 2).await.unwrap();
        assert_eq!(tail, "c\nd");
    }
}

#[cfg(test)]
mod operation_lifetime_tests {
    use super::*;
    use crate::config::{
        AgentPathsConfig, ContainerdConfig, LoggingConfig, NetworkingConfig, ServerConfig,
        SftpConfigSection,
    };
    use std::sync::atomic::{AtomicBool, Ordering};

    fn handler(dir: &std::path::Path) -> WebSocketHandler {
        let d = dir.to_path_buf();
        let config = Arc::new(AgentConfig {
            server: ServerConfig {
                backend_url: "ws://127.0.0.1:1".into(),
                node_id: "n".into(),
                api_key: "k".into(),
                hostname: "h".into(),
                data_dir: d.clone(),
                max_connections: 1,
                console_log_dir: d.join("console"),
            },
            containerd: ContainerdConfig {
                socket_path: d.join("c.sock"),
                namespace: "catalyst".into(),
                cni_dir: d.join("cni"),
                cni_bin_dir: d.join("cni-bin"),
                cni_data_dir: d.join("cni-data"),
                cni_results_dir: d.join("cni-results"),
                cni_bridge_name: "catalyst0".into(),
                cni_bridge_subnet: "10.42.0.0/16".into(),
                allow_host_network: false,
                systemd_override_dir: d.join("systemd"),
            },
            networking: NetworkingConfig::default(),
            logging: LoggingConfig {
                level: "info".into(),
                format: "text".into(),
            },
            agent: AgentPathsConfig::default(),
            sftp: SftpConfigSection::default(),
        });
        let runtime = Arc::new(
            ContainerdRuntime::test_stub(crate::ContainerdRuntimeConfig {
                socket_path: config.containerd.socket_path.clone(),
                namespace: "catalyst".into(),
                dns_servers: config.networking.dns_servers.clone(),
                console_log_dir: config.server.console_log_dir.clone(),
                cni_results_dir: config.containerd.cni_results_dir.clone(),
                cni_data_dir: config.containerd.cni_data_dir.clone(),
                cni_dir: config.containerd.cni_dir.clone(),
                cni_bin_dir: config.containerd.cni_bin_dir.clone(),
                cni_bridge_name: "catalyst0".into(),
                cni_bridge_subnet: "10.42.0.0/16".into(),
                allow_host_network: false,
            })
            .expect("stub"),
        );
        WebSocketHandler::new(
            config,
            runtime,
            Arc::new(FileManager::new(d.clone())),
            Arc::new(StorageManager::new(d)),
            Arc::new(RwLock::new(false)),
        )
    }

    #[tokio::test]
    async fn operations_survive_connection_task_abort() {
        let dir = tempfile::tempdir().unwrap();
        let h = handler(dir.path());
        let done = Arc::new(AtomicBool::new(false));
        let flag = done.clone();
        h.spawn_operation(async move {
            tokio::time::sleep(std::time::Duration::from_millis(100)).await;
            flag.store(true, Ordering::SeqCst);
        })
        .await;
        // What a WS disconnect does.
        h.connection_tasks.lock().await.abort_all();
        tokio::time::sleep(std::time::Duration::from_millis(300)).await;
        assert!(
            done.load(Ordering::SeqCst),
            "operation was cancelled by disconnect"
        );
    }

    #[tokio::test]
    async fn spawn_operation_reaps_finished_tasks() {
        let dir = tempfile::tempdir().unwrap();
        let h = handler(dir.path());
        for _ in 0..50 {
            h.spawn_operation(async {}).await;
            tokio::task::yield_now().await;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        h.spawn_operation(async {}).await;
        assert!(h.operation_tasks.lock().await.len() <= 2);
    }

    #[tokio::test]
    async fn server_lock_for_msg_keys_by_server_id_then_uuid() {
        let dir = tempfile::tempdir().unwrap();
        let h = handler(dir.path());
        let by_id = h
            .server_lock_for_msg(&serde_json::json!({"serverId": "a", "serverUuid": "b"}))
            .await;
        assert!(Arc::ptr_eq(&by_id, &h.server_lock("a").await));
        let by_uuid = h
            .server_lock_for_msg(&serde_json::json!({"serverUuid": "b"}))
            .await;
        assert!(Arc::ptr_eq(&by_uuid, &h.server_lock("b").await));
    }

    async fn seed_server(h: &WebSocketHandler, id: &str) {
        h.server_lock(id).await;
        h.server_ports
            .write()
            .await
            .insert(id.into(), ("c".into(), 25565));
        h.server_health_state.write().await.insert(id.into(), true);
        h.start_server_messages
            .write()
            .await
            .insert(id.into(), Value::Null);
        h.log_stream_offsets
            .lock()
            .unwrap()
            .insert(id.into(), (1, 2));
    }

    #[tokio::test]
    async fn stop_clears_runtime_state_but_keeps_lock_and_offsets() {
        let dir = tempfile::tempdir().unwrap();
        let h = handler(dir.path());
        seed_server(&h, "srv").await;
        seed_server(&h, "other").await;

        h.clear_stopped_server_state("srv").await;

        assert!(!h.server_ports.read().await.contains_key("srv"));
        assert!(!h.server_health_state.read().await.contains_key("srv"));
        assert!(!h.start_server_messages.read().await.contains_key("srv"));
        // Still a live server: lock and console offsets survive a stop.
        assert!(h.server_locks.read().await.contains_key("srv"));
        assert!(h.log_stream_offsets.lock().unwrap().contains_key("srv"));
        // Other servers untouched.
        assert!(h.server_ports.read().await.contains_key("other"));
    }

    #[tokio::test]
    async fn forget_server_state_clears_every_per_server_map() {
        let dir = tempfile::tempdir().unwrap();
        let h = handler(dir.path());
        let _lock = h.server_lock("srv").await;
        h.server_ports
            .write()
            .await
            .insert("srv".into(), ("c".into(), 25565));
        h.server_health_state
            .write()
            .await
            .insert("srv".into(), true);
        h.start_server_messages
            .write()
            .await
            .insert("srv".into(), Value::Null);
        h.log_stream_offsets
            .lock()
            .unwrap()
            .insert("srv".into(), (1, 2));
        h.server_lock("other").await;

        h.forget_server_state(&["srv", ""]).await;

        assert!(!h.server_locks.read().await.contains_key("srv"));
        assert!(h.server_locks.read().await.contains_key("other"));
        assert!(h.server_ports.read().await.is_empty());
        assert!(h.server_health_state.read().await.is_empty());
        assert!(h.start_server_messages.read().await.is_empty());
        assert!(h.log_stream_offsets.lock().unwrap().is_empty());
    }
}
