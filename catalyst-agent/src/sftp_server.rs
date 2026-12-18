//! SFTP server module for the Catalyst Agent.
//!
//! Runs an SSH/SFTP server on the node, allowing users to connect
//! with standard SFTP clients (FileZilla, WinSCP, etc.).
//!
//! Authentication is delegated to the backend via
//! `POST /api/agent/sftp/validate-token`. The backend validates
//! the `sftp_`-prefixed token and returns the userId + permissions.
//!
//! File operations use the existing `FileManager` for path resolution
//! and sandbox enforcement.
//!
//! ## Handle Strategy
//!
//! SFTP handles are opaque strings returned by `open`/`opendir` and
//! passed back to `read`/`write`/`readdir`/`close`. We encode the
//! path directly in the handle string so we don't need mutable state
//! across async method calls:
//! - File handles: `"file:{counter}:{path}"`
//! - Dir handles:  `"dir:{counter}:{path}"`
//!
//! ## Readdir Pagination
//!
//! The SFTP protocol calls `readdir` repeatedly until it returns EOF.
//! Since our handler methods return `impl Future` and can't share
//! mutable state across calls, we return **all** entries on the first
//! call and the client caches them. Subsequent calls return EOF.
//! (This matches how most SFTP server implementations work in practice.)

use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::io::SeekFrom;
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::time::{Duration, Instant};

use libc::ENOSPC;
use tokio::io::{AsyncReadExt, AsyncSeekExt, AsyncWriteExt};

use russh::keys::ssh_key;
use russh::server::{Auth, ChannelOpenHandle, Msg, Server, Session};
use russh::{Channel, ChannelId, MethodKind, MethodSet};
use russh_sftp::protocol::{
    File, FileAttributes, Handle, Name, OpenFlags, Packet, Status, StatusCode, Version,
};
use russh_sftp::server::StatusReply;

use crate::config::AgentConfig;
use crate::file_manager::FileManager;

/// Largest SFTP READ reply. Clients can reissue short reads until EOF;
/// returning a smaller reply avoids attacker-controlled multi-gigabyte buffers.
const MAX_SFTP_READ_CHUNK: usize = 1024 * 1024;
// ---------------------------------------------------------------------------
// File-change notifications
// ---------------------------------------------------------------------------
//
// The panel's file manager refreshes on the `server_files_changed` SSE event.
// Web uploads emit it from the backend's file routes; SFTP mutations happen
// entirely on the node, so the agent reports them over its own control-plane
// WebSocket and the gateway translates the message into the same SSE event.
//
// The message carries `serverId` (mandatory: the gateway fans out per server
// and applies access scoping) and mirrors the backend's payload shape
// (routes/servers/files.ts `notifyFileChange`): `{ type, serverId, action,
// path | from/to, timestamp }`.

/// Backend-visible message type. The gateway maps this onto the
/// `server_files_changed` SSE event.
const FILES_CHANGED_MESSAGE_TYPE: &str = "server_files_changed";

/// Coalescing window for repeated writes to the same (server, path).
///
/// SFTP delivers a file as many `write` calls at increasing offsets (32 KB
/// chunks in practice). Emitting per chunk would flood the panel for a large
/// upload, so successive writes to one path collapse into a single event.
const WRITE_COALESCE_WINDOW: std::time::Duration = std::time::Duration::from_secs(1);

/// Paths with a pending coalesced write, keyed by `"{server_id}\u{1}{path}"`.
/// Value = when the first un-emitted write for that path was seen.
static PENDING_WRITES: std::sync::LazyLock<std::sync::Mutex<HashMap<String, std::time::Instant>>> =
    std::sync::LazyLock::new(|| std::sync::Mutex::new(HashMap::new()));

/// Lock the pending-write map, recovering from poisoning like DIR_READ_STATE.
fn pending_writes_lock() -> std::sync::MutexGuard<'static, HashMap<String, std::time::Instant>> {
    PENDING_WRITES.lock().unwrap_or_else(|poisoned| {
        tracing::warn!("PENDING_WRITES mutex was poisoned; recovering inner map");
        poisoned.into_inner()
    })
}

/// Key uniquely identifying one (server, path) coalescing slot.
///
/// The separator is a control character that cannot appear in a resolved SFTP
/// path, so `({"a", "b/c"})` can never collide with `({"a/b", "c"})`.
fn write_coalesce_key(server_id: &str, path: &str) -> String {
    format!("{}\u{1}{}", server_id, path)
}

/// Pure coalescing decision over a set of recently-emitted `(server, path)`
/// keys. Split out from the global map so the rule can be tested exactly,
/// without sharing process-wide mutable state between tests.
///
/// Returns `true` when this write should emit. On `true` the key is recorded at
/// `now`; expired entries are swept so the map stays bounded on a long-lived
/// agent that touches many distinct paths.
fn coalesce_write_at(
    seen: &mut HashMap<String, std::time::Instant>,
    key: &str,
    now: std::time::Instant,
    window: std::time::Duration,
) -> bool {
    seen.retain(|_, first_seen| now.saturating_duration_since(*first_seen) < window);
    if seen.contains_key(key) {
        return false;
    }
    seen.insert(key.to_string(), now);
    true
}

/// Decide whether a write to `(server_id, path)` should emit now.
///
/// Returns `true` only for the first write of a burst: within
/// [`WRITE_COALESCE_WINDOW`] further writes to the same path are suppressed, so
/// a chunked upload produces a bounded number of events regardless of size.
/// The first emit is never delayed — the panel must not wait a second to hear
/// that a file changed, and SFTP gives no reliable "final chunk" signal.
fn should_emit_write(server_id: &str, path: &str, now: std::time::Instant) -> bool {
    let key = write_coalesce_key(server_id, path);
    let mut pending = pending_writes_lock();
    coalesce_write_at(&mut pending, &key, now, WRITE_COALESCE_WINDOW)
}

/// Build the `server_files_changed` payload for one mutation.
///
/// `action` uses the same vocabulary as the backend's file routes (`write`,
/// `create`, `delete`, `rename`, `permissions`, `mkdir`, `rmdir`). `path` is the
/// SFTP-visible path; `rename` sends `from`/`to` instead, matching the backend.
fn files_changed_payload(
    server_id: &str,
    action: &str,
    path: Option<&str>,
    from: Option<&str>,
    to: Option<&str>,
) -> Option<serde_json::Value> {
    // A missing server id would make the gateway drop the event (it fans out
    // per server and scopes access by it), and a payload without a path cannot
    // be invalidated by the frontend. Refuse to emit either.
    if server_id.is_empty() {
        return None;
    }
    if path.is_none() && (from.is_none() || to.is_none()) {
        return None;
    }
    let mut payload = serde_json::json!({
        "type": FILES_CHANGED_MESSAGE_TYPE,
        "serverId": server_id,
        "action": action,
        "timestamp": crate::clock::now_millis(),
    });
    let obj = payload.as_object_mut()?;
    if let Some(p) = path {
        obj.insert("path".to_string(), serde_json::Value::String(p.to_string()));
    }
    if let Some(f) = from {
        obj.insert("from".to_string(), serde_json::Value::String(f.to_string()));
    }
    if let Some(t) = to {
        obj.insert("to".to_string(), serde_json::Value::String(t.to_string()));
    }
    Some(payload)
}

/// Emit a file-change notification for a successful SFTP mutation.
///
/// Fire-and-forget: the payload is handed to the control-plane WebSocket
/// dispatcher, which spawns the send (and falls back to the existing
/// buffer-for-replay path when disconnected). A failure or a missing handler
/// is logged and dropped — it must never fail or delay the SFTP operation.
fn notify_files_changed(
    server_id: &str,
    action: &str,
    path: Option<&str>,
    from: Option<&str>,
    to: Option<&str>,
) {
    let Some(payload) = files_changed_payload(server_id, action, path, from, to) else {
        return;
    };
    let text = payload.to_string();
    if !crate::websocket_handler::dispatch_outbound_event(text) {
        tracing::debug!(
            "SFTP {} for server {} not dispatched (agent WebSocket not ready)",
            action,
            server_id
        );
    }
}

// ---------------------------------------------------------------------------
// SFTP server configuration
// ---------------------------------------------------------------------------

/// SFTP-specific configuration extracted from AgentConfig.
#[derive(Debug, Clone)]
pub struct SftpConfig {
    /// Port the SFTP server listens on.
    pub port: u16,
    /// Path to the SSH host key file.
    pub host_key_path: PathBuf,
    /// Whether SFTP is enabled.
    pub enabled: bool,
    /// Backend HTTP URL for token validation.
    pub backend_url: String,
    /// Agent API key for authenticating with the backend.
    pub api_key: String,
    /// Node ID for authenticating with the backend.
    pub node_id: String,
}

impl SftpConfig {
    pub fn from_agent_config(config: &AgentConfig) -> Self {
        let backend_http = {
            let url = config.server.backend_url.clone();
            let stripped = if let Some(rest) = url.strip_prefix("wss://") {
                format!("https://{}", rest)
            } else if let Some(rest) = url.strip_prefix("ws://") {
                format!("http://{}", rest)
            } else {
                url
            };
            stripped
                .trim_end_matches("/ws")
                .trim_end_matches('/')
                .to_string()
        };

        Self {
            port: std::env::var("SFTP_PORT")
                .ok()
                .and_then(|v| v.parse().ok())
                .unwrap_or(config.sftp.port),
            host_key_path: std::env::var("SFTP_HOST_KEY")
                .ok()
                .map(PathBuf::from)
                .unwrap_or_else(|| config.sftp.host_key_path.clone()),
            enabled: sftp_enabled_effective(config),
            backend_url: backend_http,
            api_key: config.server.api_key.clone(),
            node_id: config.server.node_id.clone(),
        }
    }
}

/// `ls -l`-style SFTP longname (OpenSSH layout). Some clients (MT Manager)
/// parse this line instead of `attrs`, so it must be 9 whitespace columns.
pub(crate) fn sftp_longname(mode: u32, size: u64, mtime: u64, name: &str) -> String {
    let kind = match mode & 0o170000 {
        0o040000 => 'd',
        0o120000 => 'l',
        0o010000 => 'p',
        0o140000 => 's',
        0o020000 => 'c',
        0o060000 => 'b',
        _ => '-',
    };
    let bit = |m: u32, c: char| if mode & m != 0 { c } else { '-' };
    let perms: String = [
        kind,
        bit(0o400, 'r'),
        bit(0o200, 'w'),
        bit(0o100, 'x'),
        bit(0o040, 'r'),
        bit(0o020, 'w'),
        bit(0o010, 'x'),
        bit(0o004, 'r'),
        bit(0o002, 'w'),
        bit(0o001, 'x'),
    ]
    .iter()
    .collect();

    // Civil date from Unix days (Howard Hinnant's algorithm), UTC.
    let days = (mtime / 86_400) as i64;
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + if month <= 2 { 1 } else { 0 };
    const MONTHS: [&str; 12] = [
        "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
    ];
    let date = format!("{} {:>2} {:>5}", MONTHS[(month - 1) as usize], day, year);

    format!("{perms}    1 catalyst catalyst {size:>8} {date} {name}")
}

/// Whether SFTP should run: the `SFTP_ENABLED` env override wins, otherwise
/// the configured `[sftp] enabled` value (default true).
pub(crate) fn sftp_enabled_effective(config: &AgentConfig) -> bool {
    std::env::var("SFTP_ENABLED")
        .ok()
        .filter(|v| !v.trim().is_empty())
        .map(|v| {
            let v = v.trim().to_ascii_lowercase();
            !(v == "false" || v == "0" || v == "no")
        })
        .unwrap_or(config.sftp.enabled)
}

// ---------------------------------------------------------------------------
// Token validation via backend
// ---------------------------------------------------------------------------

/// Shared HTTP client: one connection pool/TLS context for every token
/// validation instead of a fresh `reqwest::Client` per password attempt.
static SFTP_HTTP_CLIENT: std::sync::LazyLock<reqwest::Client> = std::sync::LazyLock::new(|| {
    reqwest::Client::builder()
        .pool_max_idle_per_host(4)
        .timeout(Duration::from_secs(10))
        .connect_timeout(Duration::from_secs(5))
        .build()
        .unwrap_or_else(|_| reqwest::Client::new())
});

const SFTP_SESSION_REVALIDATE_INTERVAL: Duration = Duration::from_secs(30);
const SFTP_AUTH_CACHE_TTL: Duration = Duration::from_secs(5);
const AUTH_BUCKET_CAPACITY: f64 = 10.0;
/// Refill 10 attempts per minute.
const AUTH_REFILL_PER_SEC: f64 = 1.0 / 6.0;
const AUTH_FAILURE_BASE_DELAY: Duration = Duration::from_millis(500);
const AUTH_FAILURE_MAX_DELAY: Duration = Duration::from_secs(30);
const AUTH_BUCKET_IDLE_EXPIRY: Duration = Duration::from_secs(600);

pub(crate) type AuthEntry = (String, String, Vec<String>);
pub(crate) type SftpValidation = Result<Option<AuthEntry>, String>;
type CachedAuth = (Instant, AuthEntry);

async fn fetch_sftp_token_validation(
    config: &SftpConfig,
    token: &str,
    server_id: &str,
) -> SftpValidation {
    let url = format!("{}/api/agent/sftp/validate-token", config.backend_url);

    let resp = SFTP_HTTP_CLIENT
        .post(&url)
        .header("x-catalyst-node-id", &config.node_id)
        .header("x-catalyst-node-token", &config.api_key)
        .header("Content-Type", "application/json")
        .json(&serde_json::json!({
            "token": token,
            "serverId": server_id,
        }))
        .timeout(Duration::from_secs(10))
        .send()
        .await
        .map_err(|e| format!("HTTP request failed: {}", e))?;

    if !resp.status().is_success() {
        return Err(format!("Backend returned status {}", resp.status()));
    }

    let body: serde_json::Value = resp
        .json()
        .await
        .map_err(|e| format!("Failed to parse response: {}", e))?;

    let data = body.get("data").ok_or("Missing data field")?;
    let valid = data.get("valid").and_then(|v| v.as_bool()).unwrap_or(false);

    if !valid {
        return Ok(None);
    }

    let user_id = data
        .get("userId")
        .and_then(|v| v.as_str())
        .ok_or("Missing userId")?
        .to_string();
    let server_uuid = data
        .get("serverUuid")
        .and_then(|v| v.as_str())
        .ok_or("Missing serverUuid")?
        .to_string();
    let permissions = data
        .get("permissions")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|v| v.as_str().map(String::from))
                .collect()
        })
        .unwrap_or_default();

    Ok(Some((user_id, server_uuid, permissions)))
}

/// Cache key for a positive validation: fingerprint instead of the raw token.
pub(crate) fn auth_cache_key(token: &str, server_id: &str) -> String {
    use sha2::{Digest, Sha256};
    let mut h = Sha256::new();
    h.update(token.as_bytes());
    h.update(b"\0");
    h.update(server_id.as_bytes());
    h.finalize().iter().map(|b| format!("{:02x}", b)).collect()
}

/// Small TTL cache of positive validation results, so repeated auth attempts
/// with the same token do not hammer the backend. Pure over `Instant` so TTL
/// behaviour is unit-testable.
pub(crate) struct AuthResultCache {
    entries: HashMap<String, CachedAuth>,
    ttl: Duration,
    max_entries: usize,
}

impl AuthResultCache {
    pub(crate) fn new(ttl: Duration) -> Self {
        Self {
            entries: HashMap::new(),
            ttl,
            max_entries: 256,
        }
    }

    pub(crate) fn get(&mut self, key: &str, now: Instant) -> Option<AuthEntry> {
        match self.entries.get(key) {
            Some((expires, value)) if now < *expires => Some(value.clone()),
            Some(_) => {
                self.entries.remove(key);
                None
            }
            None => None,
        }
    }

    pub(crate) fn insert(&mut self, key: String, value: AuthEntry, now: Instant) {
        if self.entries.len() >= self.max_entries {
            self.entries.retain(|_, (expires, _)| now < *expires);
            if self.entries.len() >= self.max_entries {
                self.entries.clear();
            }
        }
        self.entries.insert(key, (now + self.ttl, value));
    }

    pub(crate) fn remove(&mut self, key: &str) {
        self.entries.remove(key);
    }
}

static AUTH_RESULT_CACHE: std::sync::LazyLock<std::sync::Mutex<AuthResultCache>> =
    std::sync::LazyLock::new(|| std::sync::Mutex::new(AuthResultCache::new(SFTP_AUTH_CACHE_TTL)));

fn auth_cache() -> std::sync::MutexGuard<'static, AuthResultCache> {
    AUTH_RESULT_CACHE
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

async fn validate_sftp_token_cached(
    config: &SftpConfig,
    token: &str,
    server_id: &str,
) -> SftpValidation {
    let key = auth_cache_key(token, server_id);
    if let Some(hit) = auth_cache().get(&key, Instant::now()) {
        return Ok(Some(hit));
    }
    let result = fetch_sftp_token_validation(config, token, server_id).await;
    match &result {
        Ok(Some(v)) => auth_cache().insert(key, v.clone(), Instant::now()),
        Ok(None) => auth_cache().remove(&key),
        Err(_) => {}
    }
    result
}

/// Per-peer authentication throttle: token bucket (10 attempts/min) plus
/// exponential failure cooldown (0.5s → 30s). Bounded map with idle pruning.
pub(crate) struct AuthRateLimiter {
    buckets: HashMap<IpAddr, AuthBucket>,
}

#[derive(Clone)]
struct AuthBucket {
    tokens: f64,
    last_refill: Instant,
    last_seen: Instant,
    failures: u32,
    blocked_until: Option<Instant>,
}

impl AuthRateLimiter {
    pub(crate) fn new() -> Self {
        Self {
            buckets: HashMap::new(),
        }
    }

    fn prune(&mut self, now: Instant) {
        if self.buckets.len() > 1024 {
            self.buckets.retain(|_, b| {
                now.saturating_duration_since(b.last_seen) < AUTH_BUCKET_IDLE_EXPIRY
            });
        }
    }

    fn bucket_mut(&mut self, peer: IpAddr, now: Instant) -> &mut AuthBucket {
        self.prune(now);
        self.buckets.entry(peer).or_insert_with(|| AuthBucket {
            tokens: AUTH_BUCKET_CAPACITY,
            last_refill: now,
            last_seen: now,
            failures: 0,
            blocked_until: None,
        })
    }

    /// Consume one attempt token, or return how long the peer must wait.
    pub(crate) fn check(&mut self, peer: IpAddr, now: Instant) -> Result<(), Duration> {
        let bucket = self.bucket_mut(peer, now);
        let elapsed = now
            .saturating_duration_since(bucket.last_refill)
            .as_secs_f64();
        bucket.tokens = (bucket.tokens + elapsed * AUTH_REFILL_PER_SEC).min(AUTH_BUCKET_CAPACITY);
        bucket.last_refill = now;
        bucket.last_seen = now;
        if let Some(until) = bucket.blocked_until {
            if now < until {
                return Err(until.saturating_duration_since(now));
            }
            bucket.blocked_until = None;
        }
        if bucket.tokens < 1.0 {
            let wait_secs = ((1.0 - bucket.tokens) / AUTH_REFILL_PER_SEC).max(0.0);
            return Err(Duration::from_secs_f64(wait_secs));
        }
        bucket.tokens -= 1.0;
        Ok(())
    }

    /// Record a failed authentication and apply exponential cooldown.
    pub(crate) fn record_failure(&mut self, peer: IpAddr, now: Instant) -> Duration {
        let bucket = self.bucket_mut(peer, now);
        bucket.failures = bucket.failures.saturating_add(1);
        let exp = bucket.failures.saturating_sub(1).min(6);
        let delay = (AUTH_FAILURE_BASE_DELAY * (1u32 << exp)).min(AUTH_FAILURE_MAX_DELAY);
        bucket.blocked_until = Some(now + delay);
        bucket.last_seen = now;
        delay
    }

    pub(crate) fn record_success(&mut self, peer: IpAddr) {
        if let Some(bucket) = self.buckets.get_mut(&peer) {
            bucket.failures = 0;
            bucket.blocked_until = None;
        }
    }
}

static AUTH_RATE_LIMITER: std::sync::LazyLock<std::sync::Mutex<AuthRateLimiter>> =
    std::sync::LazyLock::new(|| std::sync::Mutex::new(AuthRateLimiter::new()));

fn auth_rate_limiter() -> std::sync::MutexGuard<'static, AuthRateLimiter> {
    AUTH_RATE_LIMITER
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// Shared, per-session authorization state. The SFTP handler checks it on every
/// operation and the revalidation task updates or revokes it, so a permission
/// change or suspension ends an already-open session.
pub(crate) struct SessionAuthState {
    permissions: std::sync::RwLock<Vec<String>>,
    revoked: AtomicBool,
}

impl SessionAuthState {
    pub(crate) fn new(permissions: Vec<String>) -> Self {
        Self {
            permissions: std::sync::RwLock::new(permissions),
            revoked: AtomicBool::new(false),
        }
    }

    pub(crate) fn snapshot(&self) -> Vec<String> {
        self.permissions
            .read()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone()
    }

    pub(crate) fn set_permissions(&self, permissions: Vec<String>) {
        *self
            .permissions
            .write()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = permissions;
    }

    pub(crate) fn revoke(&self) {
        self.revoked.store(true, Ordering::SeqCst);
    }

    pub(crate) fn is_revoked(&self) -> bool {
        self.revoked.load(Ordering::SeqCst)
    }

    pub(crate) fn has_permission(&self, perm: &str) -> bool {
        if self.is_revoked() {
            return false;
        }
        let perms = self
            .permissions
            .read()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        perms.iter().any(|p| p == "*" || p == perm)
    }
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum RevalidationOutcome {
    Unchanged,
    Update(Vec<String>),
    Revoke(&'static str),
    Transient,
}

/// Decide what a revalidation response means for an open session. A token
/// that is no longer valid or now binds a different user/server revokes the
/// session; a transient backend error keeps the current permissions and retries.
pub(crate) fn classify_revalidation(
    response: &SftpValidation,
    expected_user: &str,
    expected_server_uuid: &str,
    current_permissions: &[String],
) -> RevalidationOutcome {
    match response {
        Ok(None) => RevalidationOutcome::Revoke("token no longer valid"),
        Ok(Some((user_id, server_uuid, permissions))) => {
            if user_id != expected_user {
                return RevalidationOutcome::Revoke("session user mismatch");
            }
            if server_uuid != expected_server_uuid {
                return RevalidationOutcome::Revoke("session server mismatch");
            }
            if permissions == current_permissions {
                RevalidationOutcome::Unchanged
            } else {
                RevalidationOutcome::Update(permissions.clone())
            }
        }
        Err(_) => RevalidationOutcome::Transient,
    }
}

/// Periodic session revalidation loop. Returns `Some(reason)` after revoking
/// the shared auth state, or `None` when the session shuts down normally.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn revalidate_session_loop<F, Fut>(
    interval: Duration,
    shutdown: Arc<tokio::sync::Notify>,
    auth: Arc<SessionAuthState>,
    expected_user: String,
    expected_server_uuid: String,
    mut validate: F,
) -> Option<&'static str>
where
    F: FnMut() -> Fut,
    Fut: Future<Output = SftpValidation>,
{
    loop {
        tokio::select! {
            _ = tokio::time::sleep(interval) => {}
            _ = shutdown.notified() => return None,
        }
        if auth.is_revoked() {
            return None;
        }
        let response = validate().await;
        let current = auth.snapshot();
        match classify_revalidation(&response, &expected_user, &expected_server_uuid, &current) {
            RevalidationOutcome::Unchanged => {}
            RevalidationOutcome::Update(permissions) => {
                tracing::info!("SFTP session permissions updated by revalidation");
                auth.set_permissions(permissions);
            }
            RevalidationOutcome::Revoke(reason) => {
                tracing::warn!("SFTP session revoked: {}", reason);
                auth.revoke();
                return Some(reason);
            }
            RevalidationOutcome::Transient => {
                if let Err(e) = &response {
                    tracing::warn!("SFTP session revalidation failed transiently: {}", e);
                }
            }
        }
    }
}

// ---------------------------------------------------------------------------
// SFTP Handler implementation (russh-sftp server::Handler trait)
// ---------------------------------------------------------------------------

static HANDLE_COUNTER: AtomicU64 = AtomicU64::new(0);

/// Tracks which directory handles have been fully read.
/// Key = handle string, Value = true if readdir has returned entries.
static DIR_READ_STATE: std::sync::LazyLock<std::sync::Mutex<HashMap<String, bool>>> =
    std::sync::LazyLock::new(|| std::sync::Mutex::new(HashMap::new()));

/// Recover from a poisoned mutex instead of panicking the SFTP task.
fn dir_read_state_lock() -> std::sync::MutexGuard<'static, HashMap<String, bool>> {
    DIR_READ_STATE.lock().unwrap_or_else(|poisoned| {
        tracing::warn!("DIR_READ_STATE mutex was poisoned; recovering inner map");
        poisoned.into_inner()
    })
}

/// SFTP handler backed by FileManager.
struct CatalystSftpHandler {
    file_manager: Arc<FileManager>,
    server_id: String,
    auth: Arc<SessionAuthState>,
    /// Directory handles opened by this session; cleared on Drop so
    /// DIR_READ_STATE does not leak if the client disconnects without close.
    open_dir_handles: Arc<std::sync::Mutex<HashSet<String>>>,
}

#[derive(Debug, Clone)]
struct SftpError(String);

impl SftpError {
    fn status_code(&self) -> StatusCode {
        // Map common error messages to appropriate SFTP status codes
        if self.0 == "EOF" {
            StatusCode::Eof
        } else if self.0.starts_with("Permission denied") {
            StatusCode::PermissionDenied
        } else if self.0.starts_with("No such file") {
            StatusCode::NoSuchFile
        } else {
            StatusCode::Failure
        }
    }
}

impl From<SftpError> for StatusCode {
    fn from(err: SftpError) -> StatusCode {
        err.status_code()
    }
}

// russh-sftp ≥2.3 requires Handler::Error: Into<StatusReply>
impl From<SftpError> for StatusReply {
    fn from(err: SftpError) -> StatusReply {
        let message = err.0.clone();
        StatusReply::new(err.status_code()).with_message(message)
    }
}

/// Auth rejection that steers the client back to password auth.
fn reject_password() -> Auth {
    Auth::Reject {
        proceed_with_methods: Some(MethodSet::from([MethodKind::Password].as_slice())),
        partial_success: false,
    }
}

impl CatalystSftpHandler {
    #[cfg_attr(not(test), allow(dead_code))]
    fn new(file_manager: Arc<FileManager>, server_id: String, permissions: Vec<String>) -> Self {
        Self::new_with_auth(
            file_manager,
            server_id,
            Arc::new(SessionAuthState::new(permissions)),
        )
    }

    fn new_with_auth(
        file_manager: Arc<FileManager>,
        server_id: String,
        auth: Arc<SessionAuthState>,
    ) -> Self {
        Self {
            file_manager,
            server_id,
            auth,
            open_dir_handles: Arc::new(std::sync::Mutex::new(HashSet::new())),
        }
    }

    /// Create a file handle encoding the path.
    fn make_file_handle(path: &str) -> String {
        let id = HANDLE_COUNTER.fetch_add(1, Ordering::Relaxed);
        format!("file:{}:{}", id, path)
    }

    /// Create a directory handle encoding the path.
    fn make_dir_handle(path: &str) -> String {
        let id = HANDLE_COUNTER.fetch_add(1, Ordering::Relaxed);
        format!("dir:{}:{}", id, path)
    }

    /// Extract the path from a handle string (format: `type:counter:path`).
    fn path_from_handle(handle: &str) -> Option<String> {
        let parts: Vec<&str> = handle.splitn(3, ':').collect();
        if parts.len() == 3 {
            Some(parts[2].to_string())
        } else {
            None
        }
    }

    fn status_ok(id: u32) -> Status {
        Status {
            id,
            status_code: StatusCode::Ok,
            error_message: String::new(),
            language_tag: String::new(),
        }
    }
}

/// Apply the attributes a client sent via SETSTAT/FSETSTAT: permissions,
/// size truncation and mtime/atime. Ownership attributes (uid/gid/user/group)
/// are ignored rather than silently pretending they were applied.
async fn apply_file_attributes(
    fm: &FileManager,
    server_id: &str,
    path: &str,
    attrs: &FileAttributes,
) -> Result<(), SftpError> {
    if let Some(mode) = attrs.permissions {
        fm.set_permissions(server_id, path, mode)
            .await
            .map_err(|e| SftpError(format!("chmod failed: {}", e)))?;
        notify_files_changed(server_id, "permissions", Some(path), None, None);
    }

    if let Some(size) = attrs.size {
        let full_path = fm
            .resolve_path_async(server_id, path)
            .await
            .map_err(|e| SftpError(format!("setstat failed: {}", e)))?;
        let open_path = full_path.clone();
        let std_file = tokio::task::spawn_blocking(move || {
            crate::file_manager::open_no_follow(&open_path, true)
        })
        .await
        .map_err(|e| SftpError(format!("setstat failed: {}", e)))?
        .map_err(|e| {
            if e.raw_os_error() == Some(libc::ELOOP) {
                SftpError("Permission denied: refusing symlink".into())
            } else {
                SftpError(format!("truncate failed: {}", e))
            }
        })?;
        let file = tokio::fs::File::from_std(std_file);
        file.set_len(size)
            .await
            .map_err(|e| SftpError(format!("truncate failed: {}", e)))?;
        notify_files_changed(server_id, "write", Some(path), None, None);
    }

    if attrs.mtime.is_some() || attrs.atime.is_some() {
        let full_path = fm
            .resolve_path_async(server_id, path)
            .await
            .map_err(|e| SftpError(format!("setstat failed: {}", e)))?;
        let atime = attrs.atime;
        let mtime = attrs.mtime;
        tokio::task::spawn_blocking(move || set_times_no_follow(&full_path, atime, mtime))
            .await
            .map_err(|e| SftpError(format!("setstat failed: {}", e)))?
            .map_err(|e| SftpError(format!("set times failed: {}", e)))?;
        notify_files_changed(server_id, "write", Some(path), None, None);
    }

    if attrs.uid.is_some() || attrs.gid.is_some() || attrs.user.is_some() || attrs.group.is_some() {
        tracing::debug!("SFTP setstat: ignoring ownership attributes (uid/gid/user/group)");
    }

    Ok(())
}

#[cfg(unix)]
fn set_times_no_follow(
    path: &std::path::Path,
    atime: Option<u32>,
    mtime: Option<u32>,
) -> std::io::Result<()> {
    use std::ffi::CString;
    use std::os::unix::ffi::OsStrExt;
    let cpath = CString::new(path.as_os_str().as_bytes())
        .map_err(|_| std::io::Error::from_raw_os_error(libc::EINVAL))?;
    let mut times = [
        libc::timespec {
            tv_sec: 0,
            tv_nsec: libc::UTIME_OMIT,
        },
        libc::timespec {
            tv_sec: 0,
            tv_nsec: libc::UTIME_OMIT,
        },
    ];
    if let Some(a) = atime {
        times[0] = libc::timespec {
            tv_sec: a as libc::time_t,
            tv_nsec: 0,
        };
    }
    if let Some(m) = mtime {
        times[1] = libc::timespec {
            tv_sec: m as libc::time_t,
            tv_nsec: 0,
        };
    }
    // SAFETY: cpath is NUL-terminated; times is a valid 2-element array.
    let rc = unsafe {
        libc::utimensat(
            libc::AT_FDCWD,
            cpath.as_ptr(),
            times.as_ptr(),
            libc::AT_SYMLINK_NOFOLLOW,
        )
    };
    if rc == 0 {
        Ok(())
    } else {
        Err(std::io::Error::last_os_error())
    }
}

impl Drop for CatalystSftpHandler {
    fn drop(&mut self) {
        // Session ended — purge any dir handles this handler still owns.
        let handles = match self.open_dir_handles.lock() {
            Ok(mut g) => g.drain().collect::<Vec<_>>(),
            Err(poisoned) => poisoned.into_inner().drain().collect::<Vec<_>>(),
        };
        if handles.is_empty() {
            return;
        }
        let mut state = dir_read_state_lock();
        for h in handles {
            state.remove(&h);
        }
    }
}

impl russh_sftp::server::Handler for CatalystSftpHandler {
    type Error = SftpError;

    fn unimplemented(&self) -> Self::Error {
        SftpError("Not implemented".to_string())
    }

    async fn init(
        &mut self,
        _version: u32,
        _extensions: HashMap<String, String>,
    ) -> Result<Version, Self::Error> {
        tracing::info!("SFTP init received");
        Ok(Version::new())
    }

    fn open(
        &mut self,
        id: u32,
        filename: String,
        pflags: OpenFlags,
        _attrs: FileAttributes,
    ) -> impl Future<Output = Result<Handle, Self::Error>> + Send {
        let fm = self.file_manager.clone();
        let server_id = self.server_id.clone();
        let auth = self.auth.clone();

        async move {
            let is_write = pflags.contains(OpenFlags::WRITE)
                || pflags.contains(OpenFlags::CREATE)
                || pflags.contains(OpenFlags::TRUNCATE);

            tracing::info!("SFTP open: {} (write={})", filename, is_write);

            if is_write && !auth.has_permission("file.write") {
                return Err(SftpError("Permission denied".into()));
            }
            if !is_write && !auth.has_permission("file.read") {
                return Err(SftpError("Permission denied".into()));
            }

            if is_write {
                // Create parent dirs and the file itself only when CREATE/TRUNCATE require it.
                // CREATE without TRUNCATE must not wipe an existing file (append/open-for-write).
                // Create parent dirs (each validated before its mkdir) and
                // resolve the target. A planted symlink at the target itself is
                // then rejected by the O_NOFOLLOW probe below.
                let full_path = fm
                    .resolve_and_ensure_parent(&server_id, &filename)
                    .await
                    .map_err(|e| SftpError(format!("Failed to resolve path: {}", e)))?;
                // O_NOFOLLOW probe: a planted symlink at the target is rejected
                // (ELOOP) instead of followed by root.
                let probe_path = full_path.clone();
                let probe = tokio::task::spawn_blocking(move || {
                    crate::file_manager::open_no_follow(&probe_path, false)
                })
                .await
                .map_err(|e| SftpError(format!("Failed to resolve path: {}", e)))?;
                match probe {
                    Ok(_) => {}
                    Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                    Err(_) => {
                        return Err(SftpError("Permission denied: refusing symlink".into()));
                    }
                }
                let exists = tokio::fs::metadata(&full_path).await.is_ok();
                let created = pflags.contains(OpenFlags::TRUNCATE)
                    || (pflags.contains(OpenFlags::CREATE) && !exists);
                if created {
                    // Only wipe/create when TRUNCATE is set, or CREATE on a missing file.
                    let _ = fm.write_file(&server_id, &filename, "").await;
                    // TRUNCATE/create is a real mutation on its own (a client may
                    // open-write and never send data). One event per open — no
                    // coalescing needed, and the subsequent chunk writes coalesce
                    // separately.
                    notify_files_changed(&server_id, "create", Some(&filename), None, None);
                } else if pflags.contains(OpenFlags::CREATE) && exists {
                    // CREATE without TRUNCATE on existing file: leave content intact.
                } else if !exists {
                    return Err(SftpError("No such file".into()));
                }
            } else {
                // Verify file exists without loading content into memory.
                let exists = fm
                    .file_exists(&server_id, &filename)
                    .await
                    .map_err(|e| SftpError(format!("Failed to open file: {}", e)))?;
                if !exists {
                    return Err(SftpError("No such file".into()));
                }
            }

            Ok(Handle {
                handle: Self::make_file_handle(&filename),
                id,
            })
        }
    }

    async fn close(&mut self, id: u32, handle: String) -> Result<Status, Self::Error> {
        // Clean up directory read state
        {
            let mut state = dir_read_state_lock();
            state.remove(&handle);
        }
        match self.open_dir_handles.lock() {
            Ok(mut owned) => {
                owned.remove(&handle);
            }
            Err(poisoned) => {
                poisoned.into_inner().remove(&handle);
            }
        }
        Ok(Self::status_ok(id))
    }

    fn read(
        &mut self,
        id: u32,
        handle: String,
        offset: u64,
        len: u32,
    ) -> impl Future<Output = Result<russh_sftp::protocol::Data, Self::Error>> + Send {
        let fm = self.file_manager.clone();
        let server_id = self.server_id.clone();
        let path = Self::path_from_handle(&handle).unwrap_or_default();
        let auth = self.auth.clone();

        async move {
            // SECURITY: reads were previously unguarded — a write-only sub-user
            // could fabricate a handle string and read in-jail files without
            // the file.read scope.
            if !auth.has_permission("file.read") {
                return Err(SftpError("Permission denied".into()));
            }
            // Stream: resolve path (permission check), then seek+read exactly
            // len bytes instead of loading the entire file into memory.
            // O_NOFOLLOW: a planted symlink at the target is rejected (ELOOP).
            let full_path = fm
                .resolve_path_async(&server_id, &path)
                .await
                .map_err(|e| SftpError(format!("Read failed: {}", e)))?;

            let open_path = full_path.clone();
            let std_file = tokio::task::spawn_blocking(move || {
                crate::file_manager::open_no_follow(&open_path, false)
            })
            .await
            .map_err(|e| SftpError(format!("Read failed: {}", e)))?
            .map_err(|e| {
                if e.raw_os_error() == Some(libc::ELOOP) {
                    SftpError("Permission denied: refusing symlink".into())
                } else {
                    SftpError(format!("Read failed: {}", e))
                }
            })?;
            let mut file = tokio::fs::File::from_std(std_file);

            let file_len = file
                .metadata()
                .await
                .map_err(|e| SftpError(format!("Read failed: {}", e)))?
                .len();

            if offset >= file_len {
                return Err(SftpError("EOF".into()));
            }

            file.seek(SeekFrom::Start(offset))
                .await
                .map_err(|e| SftpError(format!("Read seek failed: {}", e)))?;

            let to_read = std::cmp::min(
                std::cmp::min(len as u64, file_len - offset),
                MAX_SFTP_READ_CHUNK as u64,
            ) as usize;
            let mut buf = vec![0u8; to_read];
            let n = file
                .read(&mut buf)
                .await
                .map_err(|e| SftpError(format!("Read failed: {}", e)))?;
            buf.truncate(n);

            if n == 0 {
                return Err(SftpError("EOF".into()));
            }

            Ok(russh_sftp::protocol::Data { id, data: buf })
        }
    }

    fn write(
        &mut self,
        id: u32,
        handle: String,
        offset: u64,
        data: Vec<u8>,
    ) -> impl Future<Output = Result<Status, Self::Error>> + Send {
        let fm = self.file_manager.clone();
        let server_id = self.server_id.clone();
        let auth = self.auth.clone();
        let path = Self::path_from_handle(&handle).unwrap_or_default();

        async move {
            if !auth.has_permission("file.write") {
                return Err(SftpError("Permission denied".into()));
            }

            // Stream: seek directly to the offset and write the chunk.
            // Cap is remaining space on the server's disk (loop quota / host FS),
            // not the panel web-upload limit.
            // SECURITY: create parents through the jail-aware resolver, which
            // validates every component *before* its mkdir. A raw
            // `create_dir_all(parent)` here resolved (and created) directories
            // outside the jail as root when an ancestor was a planted symlink.
            let full_path = fm
                .resolve_and_ensure_parent(&server_id, &path)
                .await
                .map_err(|e| SftpError(format!("Write failed: {}", e)))?;

            if let Err(e) = fm
                .ensure_write_fits(&full_path, offset, data.len() as u64)
                .await
            {
                return Err(SftpError(e.to_string()));
            }

            // O_NOFOLLOW: never open through a planted symlink. Try a
            // no-follow open first; only when the file is missing fall back
            // to an O_EXCL create (which also refuses symlinks).
            let open_path = full_path.clone();
            let open_result =
                tokio::task::spawn_blocking(move || -> std::io::Result<std::fs::File> {
                    match crate::file_manager::open_no_follow(&open_path, true) {
                        Ok(f) => Ok(f),
                        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                            use std::os::unix::fs::OpenOptionsExt;
                            std::fs::OpenOptions::new()
                                .write(true)
                                .create_new(true)
                                .custom_flags(libc::O_NOFOLLOW)
                                .open(&open_path)
                        }
                        Err(e) => Err(e),
                    }
                })
                .await
                .map_err(|e| SftpError(format!("Write failed: {}", e)))?;
            let std_file = match open_result {
                Ok(f) => f,
                Err(e) => {
                    return Err(if e.raw_os_error() == Some(libc::ELOOP) {
                        SftpError("Permission denied: refusing symlink".into())
                    } else {
                        SftpError(format!("Write failed: {}", e))
                    });
                }
            };
            let mut file = tokio::fs::File::from_std(std_file);

            file.seek(SeekFrom::Start(offset))
                .await
                .map_err(|e| SftpError(format!("Write seek failed: {}", e)))?;

            file.write_all(&data).await.map_err(|e| {
                if e.raw_os_error() == Some(ENOSPC) {
                    SftpError("No space left on device".into())
                } else {
                    SftpError(format!("Write failed: {}", e))
                }
            })?;

            // SFTP writes bypass FileManager, so ownership is fixed here:
            // hand the file (and created parents) to the container user (#237).
            crate::ownership::ensure_container_owned(fm.data_dir(), &full_path).await;

            // Only after the bytes are durably written: coalesced so a chunked
            // upload emits once per window instead of once per 32 KB chunk.
            if should_emit_write(&server_id, &path, std::time::Instant::now()) {
                notify_files_changed(&server_id, "write", Some(&path), None, None);
            }

            Ok(Self::status_ok(id))
        }
    }

    fn lstat(
        &mut self,
        id: u32,
        path: String,
    ) -> impl Future<Output = Result<russh_sftp::protocol::Attrs, Self::Error>> + Send {
        let fm = self.file_manager.clone();
        let server_id = self.server_id.clone();
        let auth = self.auth.clone();

        async move {
            if !auth.has_permission("file.read") {
                return Err(SftpError("Permission denied".into()));
            }
            let full_path = fm
                .resolve_path_async(&server_id, &path)
                .await
                .map_err(|e| SftpError(format!("{}", e)))?;

            let metadata = tokio::fs::symlink_metadata(&full_path)
                .await
                .map_err(|e| SftpError(format!("lstat failed: {}", e)))?;

            Ok(russh_sftp::protocol::Attrs {
                id,
                attrs: FileAttributes::from(&metadata),
            })
        }
    }

    fn fstat(
        &mut self,
        id: u32,
        handle: String,
    ) -> impl Future<Output = Result<russh_sftp::protocol::Attrs, Self::Error>> + Send {
        let fm = self.file_manager.clone();
        let server_id = self.server_id.clone();
        let path = Self::path_from_handle(&handle).unwrap_or_default();
        let auth = self.auth.clone();

        async move {
            if !auth.has_permission("file.read") {
                return Err(SftpError("Permission denied".into()));
            }
            let full_path = fm
                .resolve_path_async(&server_id, &path)
                .await
                .map_err(|e| SftpError(format!("{}", e)))?;

            let metadata = tokio::fs::metadata(&full_path)
                .await
                .map_err(|e| SftpError(format!("fstat failed: {}", e)))?;

            Ok(russh_sftp::protocol::Attrs {
                id,
                attrs: FileAttributes::from(&metadata),
            })
        }
    }

    fn setstat(
        &mut self,
        id: u32,
        path: String,
        attrs: FileAttributes,
    ) -> impl Future<Output = Result<Status, Self::Error>> + Send {
        let fm = self.file_manager.clone();
        let server_id = self.server_id.clone();
        let auth = self.auth.clone();

        async move {
            if !auth.has_permission("file.write") {
                return Err(SftpError("Permission denied".into()));
            }
            apply_file_attributes(&fm, &server_id, &path, &attrs).await?;
            Ok(Self::status_ok(id))
        }
    }

    fn fsetstat(
        &mut self,
        id: u32,
        handle: String,
        attrs: FileAttributes,
    ) -> impl Future<Output = Result<Status, Self::Error>> + Send {
        let fm = self.file_manager.clone();
        let server_id = self.server_id.clone();
        let auth = self.auth.clone();
        let path = Self::path_from_handle(&handle).unwrap_or_default();
        async move {
            if !auth.has_permission("file.write") {
                return Err(SftpError("Permission denied".into()));
            }
            if path.is_empty() {
                return Err(SftpError("Invalid handle".into()));
            }
            apply_file_attributes(&fm, &server_id, &path, &attrs).await?;
            Ok(Self::status_ok(id))
        }
    }

    fn opendir(
        &mut self,
        id: u32,
        path: String,
    ) -> impl Future<Output = Result<Handle, Self::Error>> + Send {
        let fm = self.file_manager.clone();
        let server_id = self.server_id.clone();
        let auth = self.auth.clone();
        let open_dirs = self.open_dir_handles.clone();

        async move {
            tracing::info!("SFTP opendir: path='{}', server_id='{}'", path, server_id);

            if !auth.has_permission("file.read") {
                return Err(SftpError("Permission denied".into()));
            }

            // Verify the directory exists
            if let Err(e) = fm.list_dir(&server_id, &path).await {
                tracing::error!("SFTP opendir: list_dir failed for '{}': {}", path, e);
                return Err(SftpError(format!("Failed to open directory: {}", e)));
            }

            let handle_str = Self::make_dir_handle(&path);

            // Mark this handle as "not yet read" and track for session Drop cleanup
            {
                let mut state = dir_read_state_lock();
                state.insert(handle_str.clone(), false);
            }
            match open_dirs.lock() {
                Ok(mut g) => {
                    g.insert(handle_str.clone());
                }
                Err(poisoned) => {
                    poisoned.into_inner().insert(handle_str.clone());
                }
            }

            Ok(Handle {
                handle: handle_str,
                id,
            })
        }
    }

    fn readdir(
        &mut self,
        id: u32,
        handle: String,
    ) -> impl Future<Output = Result<Name, Self::Error>> + Send {
        let fm = self.file_manager.clone();
        let server_id = self.server_id.clone();
        let path = Self::path_from_handle(&handle).unwrap_or_default();
        let auth = self.auth.clone();

        async move {
            // SECURITY: dir handles are forgeable strings — without this gate
            // a write-only subuser could enumerate directory metadata.
            if !auth.has_permission("file.read") {
                return Err(SftpError("Permission denied".into()));
            }
            tracing::info!("SFTP readdir: {}", path);

            // Check if this handle has already been read
            let already_read = {
                let mut state = dir_read_state_lock();
                match state.get_mut(&handle) {
                    Some(done) => {
                        if *done {
                            true
                        } else {
                            *done = true;
                            false
                        }
                    }
                    None => false,
                }
            };

            if already_read {
                // Second call → signal EOF
                tracing::info!("SFTP readdir: EOF for {}", path);
                return Err(SftpError("EOF".into()));
            }

            let entries = fm
                .list_dir(&server_id, &path)
                .await
                .map_err(|e| SftpError(format!("readdir failed: {}", e)))?;

            if entries.is_empty() {
                return Err(SftpError("EOF".into()));
            }

            let files: Vec<File> = entries
                .iter()
                .map(|e| {
                    // Keep st_mode type bits; clients (e.g. MT Manager) need
                    // S_IFDIR/S_IFREG to tell entries apart.
                    let mode = if e.is_dir {
                        0o040000 | (e.mode & 0o7777)
                    } else if e.mode & 0o170000 == 0 {
                        0o100000 | (e.mode & 0o7777)
                    } else {
                        e.mode
                    };
                    let longname = sftp_longname(mode, e.size, e.modified, &e.name);

                    let attrs = FileAttributes {
                        size: Some(e.size),
                        permissions: Some(mode),
                        mtime: Some(e.modified as u32),
                        atime: Some(e.modified as u32),
                        ..Default::default()
                    };

                    File {
                        filename: e.name.clone(),
                        longname,
                        attrs,
                    }
                })
                .collect();

            Ok(Name { id, files })
        }
    }

    fn remove(
        &mut self,
        id: u32,
        filename: String,
    ) -> impl Future<Output = Result<Status, Self::Error>> + Send {
        let fm = self.file_manager.clone();
        let server_id = self.server_id.clone();
        let auth = self.auth.clone();
        async move {
            if !auth.has_permission("file.write") {
                return Err(SftpError("Permission denied".into()));
            }
            fm.delete_file(&server_id, &filename)
                .await
                .map_err(|e| SftpError(format!("{}", e)))?;
            notify_files_changed(&server_id, "delete", Some(&filename), None, None);
            Ok(Self::status_ok(id))
        }
    }

    fn mkdir(
        &mut self,
        id: u32,
        path: String,
        _attrs: FileAttributes,
    ) -> impl Future<Output = Result<Status, Self::Error>> + Send {
        let fm = self.file_manager.clone();
        let server_id = self.server_id.clone();
        let auth = self.auth.clone();
        async move {
            if !auth.has_permission("file.write") {
                return Err(SftpError("Permission denied".into()));
            }
            fm.mkdir(&server_id, &path)
                .await
                .map_err(|e| SftpError(format!("{}", e)))?;
            notify_files_changed(&server_id, "mkdir", Some(&path), None, None);
            Ok(Self::status_ok(id))
        }
    }

    fn rmdir(
        &mut self,
        id: u32,
        path: String,
    ) -> impl Future<Output = Result<Status, Self::Error>> + Send {
        let fm = self.file_manager.clone();
        let server_id = self.server_id.clone();
        let auth = self.auth.clone();
        async move {
            if !auth.has_permission("file.write") {
                return Err(SftpError("Permission denied".into()));
            }
            fm.delete_file(&server_id, &path)
                .await
                .map_err(|e| SftpError(format!("{}", e)))?;
            notify_files_changed(&server_id, "rmdir", Some(&path), None, None);
            Ok(Self::status_ok(id))
        }
    }

    fn realpath(
        &mut self,
        id: u32,
        path: String,
    ) -> impl Future<Output = Result<Name, Self::Error>> + Send {
        let fm = self.file_manager.clone();
        let server_id = self.server_id.clone();
        let auth = self.auth.clone();

        async move {
            if !auth.has_permission("file.read") {
                return Err(SftpError("Permission denied".into()));
            }
            tracing::info!("SFTP realpath: path='{}', server_id='{}'", path, server_id);

            let full_path = match fm.resolve_path_async(&server_id, &path).await {
                Ok(p) => p,
                Err(e) => {
                    tracing::error!("SFTP realpath: resolve_path failed for '{}': {}", path, e);
                    return Err(SftpError(format!("{}", e)));
                }
            };

            let base = match fm.resolve_path_async(&server_id, "/").await {
                Ok(p) => p,
                Err(e) => {
                    tracing::error!("SFTP realpath: resolve_path '/' failed: {}", e);
                    return Err(SftpError(format!("{}", e)));
                }
            };

            let relative = full_path.strip_prefix(&base).unwrap_or(&full_path);
            let sftp_path = format!("/{}", relative.to_string_lossy().trim_start_matches('/'));

            tracing::info!("SFTP realpath: resolved '{}' -> '{}'", path, sftp_path);

            Ok(Name {
                id,
                files: vec![File::dummy(sftp_path)],
            })
        }
    }

    fn stat(
        &mut self,
        id: u32,
        path: String,
    ) -> impl Future<Output = Result<russh_sftp::protocol::Attrs, Self::Error>> + Send {
        let fm = self.file_manager.clone();
        let server_id = self.server_id.clone();
        let auth = self.auth.clone();

        async move {
            if !auth.has_permission("file.read") {
                return Err(SftpError("Permission denied".into()));
            }
            tracing::info!("SFTP stat: path='{}', server_id='{}'", path, server_id);

            let full_path = match fm.resolve_path_async(&server_id, &path).await {
                Ok(p) => p,
                Err(e) => {
                    tracing::error!("SFTP stat: resolve_path failed for '{}': {}", path, e);
                    return Err(SftpError(format!("{}", e)));
                }
            };

            let metadata = tokio::fs::metadata(&full_path).await.map_err(|e| {
                tracing::error!("SFTP stat: metadata failed for {:?}: {}", full_path, e);
                SftpError(format!("stat failed: {}", e))
            })?;

            Ok(russh_sftp::protocol::Attrs {
                id,
                attrs: FileAttributes::from(&metadata),
            })
        }
    }

    async fn rename(
        &mut self,
        id: u32,
        oldpath: String,
        newpath: String,
    ) -> Result<Status, Self::Error> {
        if !self.auth.has_permission("file.write") {
            return Err(SftpError("Permission denied".into()));
        }
        self.file_manager
            .rename_file(&self.server_id, &oldpath, &newpath)
            .await
            .map_err(|e| SftpError(format!("{}", e)))?;
        // Backend sends rename as from/to (no `path`); mirror that shape.
        notify_files_changed(
            &self.server_id,
            "rename",
            None,
            Some(&oldpath),
            Some(&newpath),
        );
        Ok(Self::status_ok(id))
    }

    async fn readlink(&mut self, _id: u32, _path: String) -> Result<Name, Self::Error> {
        Err(SftpError("Not implemented".into()))
    }

    async fn symlink(
        &mut self,
        _id: u32,
        _linkpath: String,
        _targetpath: String,
    ) -> Result<Status, Self::Error> {
        Err(SftpError("Not implemented".into()))
    }

    fn extended(
        &mut self,
        _id: u32,
        request: String,
        _data: Vec<u8>,
    ) -> impl Future<Output = Result<Packet, Self::Error>> + Send {
        let request = request.clone();
        async move { Err(SftpError(format!("Unsupported extension: {}", request))) }
    }
}

// ---------------------------------------------------------------------------
// SSH server implementation
// ---------------------------------------------------------------------------

struct CatalystSshServer {
    config: Arc<SftpConfig>,
    file_manager: Arc<FileManager>,
    clients: Arc<AtomicUsize>,
}

impl Server for CatalystSshServer {
    type Handler = SshSession;

    fn new_client(&mut self, peer_addr: Option<std::net::SocketAddr>) -> Self::Handler {
        let count = self.clients.fetch_add(1, Ordering::Relaxed) + 1;
        tracing::info!(
            "New SFTP connection from {:?} (total clients: {})",
            peer_addr,
            count
        );
        SshSession {
            config: self.config.clone(),
            file_manager: self.file_manager.clone(),
            peer: peer_addr,
            authenticated: false,
            user_id: None,
            server_id: None,
            auth: Arc::new(SessionAuthState::new(Vec::new())),
            token: None,
            auth_server_id: None,
            clients: self.clients.clone(),
            channels: Arc::new(tokio::sync::Mutex::new(HashMap::new())),
            shutdown: Arc::new(tokio::sync::Notify::new()),
        }
    }
}

struct SshSession {
    config: Arc<SftpConfig>,
    file_manager: Arc<FileManager>,
    peer: Option<SocketAddr>,
    authenticated: bool,
    user_id: Option<String>,
    server_id: Option<String>,
    /// Shared live authorization state checked by the SFTP handler.
    auth: Arc<SessionAuthState>,
    /// Original token and username used for auth, kept for periodic
    /// revalidation of the open session.
    token: Option<String>,
    auth_server_id: Option<String>,
    clients: Arc<AtomicUsize>,
    /// Channels stored when `channel_open_session` fires, retrieved in
    /// `subsystem_request` so we can convert them to an async stream
    /// for the SFTP subsystem.
    channels: Arc<tokio::sync::Mutex<HashMap<ChannelId, Channel<Msg>>>>,
    /// Signals the session revalidation task to stop when this handler drops.
    shutdown: Arc<tokio::sync::Notify>,
}

impl Drop for SshSession {
    fn drop(&mut self) {
        self.clients.fetch_sub(1, Ordering::Relaxed);
        self.shutdown.notify_one();
    }
}

impl russh::server::Handler for SshSession {
    type Error = anyhow::Error;

    async fn auth_publickey_offered(
        &mut self,
        _user: &str,
        _public_key: russh::server::PublicKeyOffer<'_>,
    ) -> Result<Auth, Self::Error> {
        // SFTP only supports password auth (sftp_ tokens).
        // Reject publickey at the offer stage so the client doesn't
        // waste time signing a challenge.
        Ok(reject_password())
    }

    async fn auth_publickey(
        &mut self,
        _user: &str,
        _public_key: russh::server::VerifiedPublicKey<'_>,
    ) -> Result<Auth, Self::Error> {
        // Reject publickey signature too (belt and suspenders).
        Ok(reject_password())
    }

    async fn auth_password(&mut self, user: &str, password: &str) -> Result<Auth, Self::Error> {
        let server_id = user;
        let peer_ip = self
            .peer
            .map(|a| a.ip())
            .unwrap_or(IpAddr::V4(Ipv4Addr::UNSPECIFIED));
        let now = Instant::now();
        if let Err(wait) = auth_rate_limiter().check(peer_ip, now) {
            tracing::warn!("SFTP auth throttled for {}: retry in {:?}", peer_ip, wait);
            return Ok(reject_password());
        }

        if !password.starts_with("sftp_") {
            tracing::warn!(
                "SFTP auth rejected: non-sftp token for server {}",
                server_id
            );
            let _ = auth_rate_limiter().record_failure(peer_ip, Instant::now());
            return Ok(reject_password());
        }

        match validate_sftp_token_cached(&self.config, password, server_id).await {
            Ok(Some((user_id, server_uuid, permissions))) => {
                auth_rate_limiter().record_success(peer_ip);
                tracing::info!(
                    "SFTP auth succeeded: user {} for server {} (uuid={})",
                    user_id,
                    server_id,
                    server_uuid
                );
                self.authenticated = true;
                self.auth.set_permissions(permissions);
                self.user_id = Some(user_id);
                self.server_id = Some(server_uuid);
                self.token = Some(password.to_string());
                self.auth_server_id = Some(server_id.to_string());
                Ok(Auth::Accept)
            }
            Ok(None) => {
                let delay = auth_rate_limiter().record_failure(peer_ip, Instant::now());
                tracing::warn!(
                    "SFTP auth failed: invalid token for server {} (cooldown {:?})",
                    server_id,
                    delay
                );
                Ok(reject_password())
            }
            Err(e) => {
                let _ = auth_rate_limiter().record_failure(peer_ip, Instant::now());
                tracing::error!("SFTP token validation error: {}", e);
                Ok(reject_password())
            }
        }
    }

    async fn channel_open_session(
        &mut self,
        channel: Channel<Msg>,
        reply: ChannelOpenHandle,
        _session: &mut Session,
    ) -> Result<(), Self::Error> {
        let mut channels = self.channels.lock().await;
        channels.insert(channel.id(), channel);
        // russh 0.62: must explicitly accept via ChannelOpenHandle
        reply.accept().await;
        Ok(())
    }

    async fn subsystem_request(
        &mut self,
        channel_id: ChannelId,
        name: &str,
        session: &mut Session,
    ) -> Result<(), Self::Error> {
        if name != "sftp" {
            tracing::warn!("Rejected subsystem request: {}", name);
            let _ = session.channel_failure(channel_id);
            return Ok(());
        }

        if !self.authenticated {
            tracing::warn!("SFTP subsystem requested before authentication");
            let _ = session.channel_failure(channel_id);
            return Ok(());
        }

        // Retrieve the channel we stored in channel_open_session.
        let channel = {
            let mut channels = self.channels.lock().await;
            channels.remove(&channel_id)
        };

        let channel = match channel {
            Some(ch) => ch,
            None => {
                tracing::error!(
                    "SFTP subsystem requested for unknown channel {}",
                    channel_id
                );
                let _ = session.channel_failure(channel_id);
                return Ok(());
            }
        };

        // Accept the subsystem and start the SFTP handler.
        session.channel_success(channel_id)?;

        let server_id = self.server_id.clone().unwrap_or_default();
        let file_manager = self.file_manager.clone();
        let auth = self.auth.clone();
        tracing::info!("SFTP subsystem started for server {}", server_id);

        // Periodically revalidate the open session against the backend so
        // permission changes, suspension, bans and token expiry end it.
        if let (Some(token), Some(auth_server_id)) =
            (self.token.clone(), self.auth_server_id.clone())
            && !token.is_empty()
            && !auth_server_id.is_empty()
        {
            let reval_config = self.config.clone();
            let expected_user = self.user_id.clone().unwrap_or_default();
            let expected_server_uuid = server_id.clone();
            let reval_auth = auth.clone();
            let shutdown = self.shutdown.clone();
            let handle = session.handle();
            let reval_channel = channel_id;
            tokio::spawn(async move {
                let validate = {
                    let config = reval_config;
                    let token = token;
                    let auth_server_id = auth_server_id;
                    move || {
                        let config = config.clone();
                        let token = token.clone();
                        let auth_server_id = auth_server_id.clone();
                        async move {
                            fetch_sftp_token_validation(&config, &token, &auth_server_id).await
                        }
                    }
                };
                if let Some(reason) = revalidate_session_loop(
                    SFTP_SESSION_REVALIDATE_INTERVAL,
                    shutdown,
                    reval_auth,
                    expected_user,
                    expected_server_uuid,
                    validate,
                )
                .await
                {
                    let _ = handle.close(reval_channel).await;
                    let _ = handle
                        .disconnect(
                            russh::Disconnect::ByApplication,
                            format!("SFTP session revoked: {}", reason),
                            "en".to_string(),
                        )
                        .await;
                }
            });
        }

        let stream = channel.into_stream();
        let handler = CatalystSftpHandler::new_with_auth(file_manager, server_id.clone(), auth);

        tracing::info!(
            "SFTP: calling russh_sftp::server::run for server {}",
            server_id
        );
        russh_sftp::server::run(stream, handler).await;
        tracing::info!(
            "SFTP: russh_sftp::server::run returned for server {}",
            server_id
        );

        Ok(())
    }

    async fn channel_eof(
        &mut self,
        channel_id: ChannelId,
        session: &mut Session,
    ) -> Result<(), Self::Error> {
        session.close(channel_id)?;
        Ok(())
    }
}

// ---------------------------------------------------------------------------
// SFTP server start function
// ---------------------------------------------------------------------------

/// Load or generate an SSH host key.
async fn load_or_generate_host_key(path: &PathBuf) -> Result<ssh_key::PrivateKey, String> {
    if tokio::fs::try_exists(path).await.unwrap_or(false) {
        let key_data = tokio::fs::read(path)
            .await
            .map_err(|e| format!("Failed to read host key: {}", e))?;
        let key_str = String::from_utf8_lossy(&key_data);
        let key = ssh_key::PrivateKey::from_openssh(key_str.as_ref())
            .map_err(|e| format!("Failed to decode host key: {}", e))?;
        return Ok(key);
    }

    tracing::warn!(
        "No SFTP host key found at {:?} — generating a new one",
        path
    );

    // russh 0.62 / ssh-key 0.7 + rand 0.10: use thread rng
    let key = ssh_key::PrivateKey::random(&mut rand::rng(), ssh_key::Algorithm::Ed25519)
        .map_err(|e| format!("Failed to generate host key: {}", e))?;

    if let Some(parent) = path.parent()
        && !parent.as_os_str().is_empty()
    {
        tokio::fs::create_dir_all(parent)
            .await
            .map_err(|e| format!("Failed to create host key directory: {}", e))?;
    }

    let pem = key
        .to_openssh(ssh_key::LineEnding::LF)
        .map_err(|e| format!("Failed to encode host key: {}", e))?;
    // Atomic write: temp file created 0600 with an unpredictable name, then
    // renamed into place; there is no window where the private key is 0640
    // under the agent umask, and a failed write leaves no loose key behind.
    crate::atomic_write::atomic_write(path, &pem)
        .await
        .map_err(|e| format!("Failed to write host key: {}", e))?;

    Ok(key)
}

/// Start the SFTP server as a background task.
pub async fn start_sftp_server(
    config: SftpConfig,
    file_manager: Arc<FileManager>,
) -> Result<(), String> {
    if !config.enabled {
        tracing::info!("SFTP server disabled — not starting");
        return Ok(());
    }

    let host_key = load_or_generate_host_key(&config.host_key_path).await?;
    let port = config.port;

    // Allow the SFTP port through the host firewall.
    // Uses a dedicated tracking key "__sftp__" so the rule is not
    // confused with per-server container port rules. SFTP only needs TCP.
    //
    // First, remove any previously-tracked SFTP rule (handles port changes
    // and ensures a clean state).
    crate::firewall_manager::FirewallManager::remove_server_ports("__sftp__").await;

    // Now add the current SFTP port.
    if let Err(e) =
        crate::firewall_manager::FirewallManager::allow_port(port, "tcp", "0.0.0.0", "__sftp__")
            .await
    {
        tracing::warn!(
            "Failed to open SFTP port {} in firewall (non-fatal): {}",
            port,
            e
        );
    }

    let clients: Arc<AtomicUsize> = Arc::new(AtomicUsize::new(0));
    let config_arc = Arc::new(config.clone());

    let mut server = CatalystSshServer {
        config: config_arc,
        file_manager,
        clients: clients.clone(),
    };

    let listen_addr = format!("0.0.0.0:{}", port);

    let russh_config = Arc::new(russh::server::Config {
        keys: vec![host_key],
        ..Default::default()
    });

    tracing::info!("SFTP server starting on port {}", port);

    server
        .run_on_address(russh_config, listen_addr.as_str())
        .await
        .map_err(|e| format!("SFTP server failed to start: {}", e))?;

    Ok(())
}

#[cfg(test)]
mod file_change_notification_tests {
    use super::*;
    use serde_json::json;
    use std::time::{Duration, Instant};

    /// The payload must match the backend's `server_files_changed` contract
    /// (routes/servers/files.ts `notifyFileChange`): type, serverId, action,
    /// optional path / from+to, plus a timestamp.
    #[test]
    fn payload_matches_backend_contract_for_path_actions() {
        let p = files_changed_payload("srv1", "write", Some("/plugins/a.jar"), None, None)
            .expect("payload");
        assert_eq!(p["type"], json!("server_files_changed"));
        assert_eq!(p["serverId"], json!("srv1"));
        assert_eq!(p["action"], json!("write"));
        assert_eq!(p["path"], json!("/plugins/a.jar"));
        assert!(p["timestamp"].is_i64());
        // Absent keys must not be present as nulls — the FE checks `typeof`.
        assert!(p.get("from").is_none());
        assert!(p.get("to").is_none());
    }

    #[test]
    fn rename_payload_uses_from_to_and_no_path() {
        let p = files_changed_payload("srv1", "rename", None, Some("/a.txt"), Some("/b.txt"))
            .expect("payload");
        assert_eq!(p["from"], json!("/a.txt"));
        assert_eq!(p["to"], json!("/b.txt"));
        assert!(
            p.get("path").is_none(),
            "rename must mirror the backend shape"
        );
    }

    /// serverId is mandatory: the gateway fans out per server and applies
    /// access scoping with it, so an empty id must never be emitted.
    #[test]
    fn payload_refuses_empty_server_id() {
        assert!(files_changed_payload("", "write", Some("/a"), None, None).is_none());
    }

    /// A payload with neither a path nor a from/to pair gives the frontend
    /// nothing to invalidate.
    #[test]
    fn payload_refuses_missing_target() {
        assert!(files_changed_payload("srv1", "write", None, None, None).is_none());
        // Half a rename is not a usable target either.
        assert!(files_changed_payload("srv1", "rename", None, Some("/a"), None).is_none());
    }

    // ── Coalescing rule ─────────────────────────────────────────────────────
    // Tested through the pure `coalesce_write_at` over a local map: the real
    // rule is process-wide, and sharing that map across parallel tests would
    // make the sweep in one test prune another's entries.

    fn emit(seen: &mut HashMap<String, Instant>, server: &str, path: &str, at: Instant) -> bool {
        let key = write_coalesce_key(server, path);
        coalesce_write_at(seen, &key, at, WRITE_COALESCE_WINDOW)
    }

    #[test]
    fn write_coalesces_within_window() {
        let mut seen = HashMap::new();
        let t0 = Instant::now();
        assert!(emit(&mut seen, "srv", "/big.bin", t0), "first write emits");
        // Chunks arriving back-to-back at increasing offsets stay silent.
        for i in 1..=64u64 {
            assert!(
                !emit(
                    &mut seen,
                    "srv",
                    "/big.bin",
                    t0 + Duration::from_millis(i * 10)
                ),
                "chunk {} within the window must be coalesced",
                i
            );
        }
    }

    #[test]
    fn write_emits_again_after_window_elapses() {
        let mut seen = HashMap::new();
        let t0 = Instant::now();
        assert!(emit(&mut seen, "srv", "/f", t0));
        assert!(!emit(
            &mut seen,
            "srv",
            "/f",
            t0 + WRITE_COALESCE_WINDOW / 2
        ));
        assert!(
            emit(&mut seen, "srv", "/f", t0 + WRITE_COALESCE_WINDOW),
            "a later burst once the window elapsed emits again"
        );
    }

    /// Coalescing is per (server, path): a busy upload must not silence a
    /// different file, and one server's activity must not silence another's.
    #[test]
    fn write_coalescing_is_keyed_by_server_and_path() {
        let mut seen = HashMap::new();
        let t0 = Instant::now();
        assert!(emit(&mut seen, "srv-a", "/a", t0));
        assert!(emit(&mut seen, "srv-a", "/b", t0), "different path emits");
        assert!(emit(&mut seen, "srv-b", "/a", t0), "different server emits");
        assert!(
            !emit(&mut seen, "srv-a", "/a", t0 + Duration::from_millis(5)),
            "the original (server, path) is still coalescing"
        );
    }

    /// The separator must make (server, path) pairs unambiguous — a server id
    /// is attacker-influenced only via the backend, but the join must still not
    /// allow two distinct pairs to share one coalescing slot.
    #[test]
    fn coalesce_key_separates_server_from_path() {
        assert_ne!(
            write_coalesce_key("a", "b/c"),
            write_coalesce_key("a/b", "c"),
            "different (server, path) pairs must not collide"
        );
    }

    /// A large upload must produce a bounded number of events: N chunks in one
    /// window yield exactly one.
    #[test]
    fn large_upload_event_count_is_bounded() {
        let mut seen = HashMap::new();
        let t0 = Instant::now();
        // 100 MB in 32 KB chunks = 3200 write calls, all inside one window.
        let chunks = 3200u64;
        // 3200 * 200us = 0.64s < the 1s window.
        let step = Duration::from_micros(200);
        let emitted = (0..chunks)
            .filter(|i| emit(&mut seen, "srv", "/huge.tar", t0 + step * (*i as u32)))
            .count();
        assert_eq!(emitted, 1, "a chunked upload within one window emits once");
        assert_eq!(seen.len(), 1, "the map holds only the one live path");
    }

    /// Expired entries are swept, so the map cannot grow without bound on a
    /// long-lived agent that touches many distinct paths.
    #[test]
    fn expired_entries_are_swept() {
        let mut seen = HashMap::new();
        let t0 = Instant::now();
        assert!(emit(&mut seen, "srv", "/a", t0));
        assert!(emit(&mut seen, "srv", "/b", t0));
        assert_eq!(seen.len(), 2);

        // A write past the window prunes the stale entries, then records its own.
        assert!(emit(&mut seen, "srv", "/c", t0 + WRITE_COALESCE_WINDOW * 3));
        assert_eq!(seen.len(), 1, "expired entries must not accumulate");
    }

    /// The global wrapper must agree with the pure rule (one smoke test — the
    /// real rule is covered above without shared state).
    #[test]
    fn global_wrapper_emits_once_per_window() {
        // Unique ids keep this test independent of any other test's entries.
        let srv = "srv-global-wrapper";
        let t0 = Instant::now();
        assert!(should_emit_write(srv, "/smoke", t0));
        assert!(!should_emit_write(
            srv,
            "/smoke",
            t0 + WRITE_COALESCE_WINDOW / 2
        ));
    }

    /// Actions shared with the backend file routes must use the same spelling,
    /// so one frontend case covers both paths. `mkdir`/`rmdir` are SFTP-only
    /// (the backend creates directories via `create`); the frontend keys its
    /// invalidation on `path`/`from`/`to`, not on `action`, so they need no
    /// frontend change.
    #[test]
    fn shared_actions_keep_the_backend_spelling() {
        const BACKEND_ACTIONS: &[&str] = &[
            "upload",
            "create",
            "compress",
            "decompress",
            "write",
            "permissions",
            "delete",
            "rename",
        ];
        for action in ["create", "write", "delete", "permissions", "rename"] {
            assert!(
                BACKEND_ACTIONS.contains(&action),
                "action {} must match the backend vocabulary",
                action
            );
        }
        for action in ["mkdir", "rmdir"] {
            assert!(
                !BACKEND_ACTIONS.contains(&action),
                "{} is SFTP-only; document it if the backend adopts it",
                action
            );
        }
    }

    #[test]
    fn session_guard_tracks_permission_changes_and_revocation() {
        // Kept from the security branch; the canonical live-auth state is
        // SessionAuthState (it carries the same live updates + revocation).
        let guard = SessionAuthState::new(vec!["file.read".to_string()]);
        assert!(guard.has_permission("file.read"));
        assert!(!guard.has_permission("file.write"));
        guard.set_permissions(vec!["file.write".to_string()]);
        assert!(!guard.has_permission("file.read"));
        assert!(guard.has_permission("file.write"));
        guard.revoke();
        assert!(!guard.has_permission("file.write"));
    }

    #[tokio::test]
    async fn oversized_read_requests_return_bounded_byte_exact_chunks() {
        use russh_sftp::server::Handler;
        let dir = tempfile::tempdir().unwrap();
        let server = dir.path().join("read-server");
        tokio::fs::create_dir(&server).await.unwrap();
        let expected: Vec<u8> = (0..MAX_SFTP_READ_CHUNK + 251)
            .map(|i| (i % 251) as u8)
            .collect();
        tokio::fs::write(server.join("binary.dat"), &expected)
            .await
            .unwrap();
        let mut handler = CatalystSftpHandler::new(
            Arc::new(FileManager::new(dir.path().to_path_buf())),
            "read-server".to_string(),
            vec!["file.read".to_string()],
        );
        let handle = CatalystSftpHandler::make_file_handle("binary.dat");
        let mut received = Vec::new();
        while received.len() < expected.len() {
            let reply = handler
                .read(1, handle.clone(), received.len() as u64, u32::MAX)
                .await
                .unwrap();
            assert!(reply.data.len() <= MAX_SFTP_READ_CHUNK);
            received.extend_from_slice(&reply.data);
        }
        assert_eq!(received, expected);
        let eof = handler
            .read(2, handle, received.len() as u64, u32::MAX)
            .await
            .unwrap_err();
        assert_eq!(eof.status_code(), StatusCode::Eof);
    }
}

#[cfg(test)]
mod security_regression_tests {
    use super::*;
    use russh_sftp::server::Handler;

    #[test]
    fn auth_rate_limiter_bucket_and_failure_cooldown() {
        let ip: IpAddr = "10.0.0.1".parse().unwrap();
        let t0 = Instant::now();
        let mut limiter = AuthRateLimiter::new();
        for i in 0..(AUTH_BUCKET_CAPACITY as usize) {
            assert!(limiter.check(ip, t0).is_ok(), "attempt {} allowed", i);
        }
        assert!(limiter.check(ip, t0).is_err(), "bucket exhausted");
        // One token refills after ~6s.
        assert!(limiter.check(ip, t0 + Duration::from_secs(7)).is_ok());

        let mut limiter = AuthRateLimiter::new();
        let d1 = limiter.record_failure(ip, t0);
        assert_eq!(d1, AUTH_FAILURE_BASE_DELAY);
        assert!(
            limiter.check(ip, t0 + Duration::from_millis(100)).is_err(),
            "failure cooldown must block"
        );
        assert!(limiter.check(ip, t0 + Duration::from_millis(600)).is_ok());
        let t1 = t0 + Duration::from_secs(2);
        let d2 = limiter.record_failure(ip, t1);
        assert_eq!(d2, AUTH_FAILURE_BASE_DELAY * 2, "exponential backoff");
        limiter.record_success(ip);
        assert!(limiter.check(ip, t1 + Duration::from_millis(1)).is_ok());
    }

    #[test]
    fn auth_positive_cache_respects_ttl_and_eviction() {
        let t0 = Instant::now();
        let mut cache = AuthResultCache::new(Duration::from_secs(5));
        let value = (
            "user1".to_string(),
            "server-uuid".to_string(),
            vec!["file.read".to_string()],
        );
        cache.insert("key".to_string(), value.clone(), t0);
        assert_eq!(cache.get("key", t0 + Duration::from_secs(4)), Some(value));
        assert_eq!(
            cache.get("key", t0 + Duration::from_secs(5)),
            None,
            "expired entry"
        );
        cache.insert("k2".to_string(), ("u".into(), "s".into(), vec![]), t0);
        cache.remove("k2");
        assert_eq!(cache.get("k2", t0), None);
        // Cache key never contains the raw token.
        let key = auth_cache_key("sftp_supersecret", "srv");
        assert!(!key.contains("sftp_supersecret"));
        assert_eq!(key.len(), 64);
    }

    #[test]
    fn revalidation_classification() {
        let current = vec!["file.read".to_string()];
        assert_eq!(
            classify_revalidation(&Ok(None), "u", "s", &current),
            RevalidationOutcome::Revoke("token no longer valid")
        );
        assert_eq!(
            classify_revalidation(&Err("timeout".into()), "u", "s", &current),
            RevalidationOutcome::Transient
        );
        assert_eq!(
            classify_revalidation(
                &Ok(Some(("u".into(), "s".into(), current.clone()))),
                "u",
                "s",
                &current
            ),
            RevalidationOutcome::Unchanged
        );
        assert_eq!(
            classify_revalidation(
                &Ok(Some((
                    "u".into(),
                    "s".into(),
                    vec!["file.read".into(), "file.write".into()]
                ))),
                "u",
                "s",
                &current
            ),
            RevalidationOutcome::Update(vec!["file.read".into(), "file.write".into()])
        );
        assert_eq!(
            classify_revalidation(
                &Ok(Some(("other".into(), "s".into(), current.clone()))),
                "u",
                "s",
                &current
            ),
            RevalidationOutcome::Revoke("session user mismatch")
        );
        assert_eq!(
            classify_revalidation(
                &Ok(Some(("u".into(), "other".into(), current.clone()))),
                "u",
                "s",
                &current
            ),
            RevalidationOutcome::Revoke("session server mismatch")
        );
    }

    #[tokio::test]
    async fn revalidation_loop_updates_permissions_then_revokes_session() {
        let auth = Arc::new(SessionAuthState::new(vec!["file.read".to_string()]));
        let shutdown = Arc::new(tokio::sync::Notify::new());
        let calls = Arc::new(AtomicUsize::new(0));
        let saw_write_before_revoke = Arc::new(AtomicBool::new(false));
        let validate = {
            let auth = auth.clone();
            let calls = calls.clone();
            let saw = saw_write_before_revoke.clone();
            move || {
                let auth = auth.clone();
                let calls = calls.clone();
                let saw = saw.clone();
                async move {
                    let n = calls.fetch_add(1, Ordering::SeqCst) + 1;
                    if n == 1 {
                        Ok(Some((
                            "u".to_string(),
                            "s".to_string(),
                            vec!["file.read".to_string(), "file.write".to_string()],
                        )))
                    } else {
                        if auth.has_permission("file.write") {
                            saw.store(true, Ordering::SeqCst);
                        }
                        Ok(None)
                    }
                }
            }
        };
        let outcome = tokio::time::timeout(
            Duration::from_secs(2),
            revalidate_session_loop(
                Duration::from_millis(10),
                shutdown,
                auth.clone(),
                "u".to_string(),
                "s".to_string(),
                validate,
            ),
        )
        .await
        .expect("revalidation loop must terminate");
        assert_eq!(outcome, Some("token no longer valid"));
        assert!(
            saw_write_before_revoke.load(Ordering::SeqCst),
            "permissions must update before revocation"
        );
        assert!(auth.is_revoked());
        assert!(!auth.has_permission("file.read"));
    }

    #[tokio::test]
    async fn revalidation_loop_stops_on_session_shutdown() {
        let auth = Arc::new(SessionAuthState::new(vec!["*".to_string()]));
        let shutdown = Arc::new(tokio::sync::Notify::new());
        let shutdown_trigger = shutdown.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(30)).await;
            shutdown_trigger.notify_one();
        });
        let outcome = tokio::time::timeout(
            Duration::from_secs(2),
            revalidate_session_loop(
                Duration::from_millis(20),
                shutdown,
                auth.clone(),
                "u".to_string(),
                "s".to_string(),
                || async { Ok(Some(("u".into(), "s".into(), vec!["*".into()]))) },
            ),
        )
        .await
        .expect("shutdown must end the loop");
        assert_eq!(outcome, None);
        assert!(!auth.is_revoked());
    }

    #[tokio::test]
    async fn host_key_is_generated_atomically_with_0600_mode() {
        let dir = tempfile::tempdir().unwrap();
        let key_path = dir.path().join("keys").join("sftp_host_key");
        let key1 = load_or_generate_host_key(&key_path).await.unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&key_path).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600, "host key must be owner-only");
        }
        // No leftover temp files beside the key.
        let entries: Vec<_> = std::fs::read_dir(key_path.parent().unwrap())
            .unwrap()
            .map(|e| e.unwrap().file_name())
            .collect();
        assert_eq!(entries.len(), 1, "leftover temp files: {:?}", entries);

        let key2 = load_or_generate_host_key(&key_path).await.unwrap();
        assert_eq!(
            key1.to_openssh(ssh_key::LineEnding::LF).unwrap(),
            key2.to_openssh(ssh_key::LineEnding::LF).unwrap()
        );
    }

    #[tokio::test]
    async fn setstat_and_fsetstat_apply_size_mtime_and_permissions() {
        let dir = tempfile::tempdir().unwrap();
        let server_dir = dir.path().join("srv1");
        tokio::fs::create_dir_all(&server_dir).await.unwrap();
        let file_path = server_dir.join("data.bin");
        tokio::fs::write(&file_path, b"0123456789").await.unwrap();
        let fm = Arc::new(FileManager::new(dir.path().to_path_buf()));
        let mut handler = CatalystSftpHandler::new(
            fm,
            "srv1".to_string(),
            vec!["file.read".into(), "file.write".into()],
        );

        let attrs = FileAttributes {
            size: Some(4),
            mtime: Some(1_234_567),
            permissions: None,
            ..Default::default()
        };
        handler
            .setstat(1, "data.bin".to_string(), attrs)
            .await
            .unwrap();
        let meta = std::fs::metadata(&file_path).unwrap();
        assert_eq!(meta.len(), 4);
        assert_eq!(std::fs::read(&file_path).unwrap(), b"0123");
        let mtime = meta
            .modified()
            .unwrap()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_secs();
        assert_eq!(mtime, 1_234_567);

        let attrs = FileAttributes {
            size: Some(2),
            permissions: Some(0o640),
            ..Default::default()
        };
        let handle = CatalystSftpHandler::make_file_handle("data.bin");
        handler.fsetstat(2, handle, attrs).await.unwrap();
        let meta = std::fs::metadata(&file_path).unwrap();
        assert_eq!(meta.len(), 2);
        assert_eq!(std::fs::read(&file_path).unwrap(), b"01");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(meta.permissions().mode() & 0o777, 0o640);
        }
    }
}

#[cfg(test)]
mod longname_tests {
    use super::sftp_longname;

    #[test]
    fn longname_is_ls_l_columns() {
        // 2026-12-18 08:45:01 UTC
        let dir = sftp_longname(0o040755, 0, 1_797_583_501, "storage");
        assert!(!dir.contains('\t'));
        let cols: Vec<&str> = dir.split_whitespace().collect();
        assert_eq!(cols.len(), 9, "{dir}");
        assert_eq!(cols[0], "drwxr-xr-x");
        assert_eq!(&cols[5..8], ["Dec", "18", "2026"]);
        assert_eq!(cols[8], "storage");

        let file = sftp_longname(0o100644, 1234, 0, "server.properties");
        let cols: Vec<&str> = file.split_whitespace().collect();
        assert_eq!(cols[0], "-rw-r--r--");
        assert_eq!(cols[4], "1234");
        assert_eq!(&cols[5..8], ["Jan", "1", "1970"]);
    }

    #[test]
    fn longname_keeps_spaces_in_name() {
        let l = sftp_longname(0o100644, 1, 0, "my world");
        assert!(l.ends_with(" my world"));
    }
}
