use std::sync::Arc;
use std::time::Duration;
use tokio::sync::{RwLock, Semaphore};

use futures::StreamExt;
use reqwest::Client;
use reqwest::Url;
use reqwest::header::LOCATION;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tracing::{error, info, warn};

use crate::config::AgentConfig;
use crate::file_manager::FileManager;
use crate::net_utils;

const POLL_CONCURRENCY: usize = 4;
// Metadata requests are cheap, but uploads, downloads, archive operations, and
// fsyncs share disks and memory with game containers. Bound active work tightly.
const MAX_CONCURRENT_REQUESTS: usize = 16;
const MAX_QUEUED_REQUESTS: usize = 128;
const RETRY_DELAY: Duration = Duration::from_secs(2);
const MAX_RETRY_DELAY: Duration = Duration::from_secs(30);
const MAX_INSTALL_URL_REDIRECTS: usize = 10;

#[derive(Debug, Deserialize)]
struct TunnelRequest {
    #[serde(rename = "requestId")]
    request_id: String,
    operation: String,
    #[serde(rename = "serverUuid")]
    server_uuid: String,
    path: String,
    data: Option<Value>,
}

#[derive(Debug, Deserialize)]
struct PollResponse {
    requests: Vec<TunnelRequest>,
}

#[derive(Debug, Serialize)]
struct TunnelResponse {
    #[serde(rename = "requestId")]
    request_id: String,
    success: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    data: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[serde(rename = "contentType")]
    content_type: Option<String>,
}

pub struct FileTunnelClient {
    config: Arc<AgentConfig>,
    file_manager: Arc<FileManager>,
    backend_connected: Arc<RwLock<bool>>,
    client: Client,
    base_url: String,
    request_semaphore: Arc<Semaphore>,
    error_sink: std::sync::RwLock<Option<crate::error_reporter::ErrorSink>>,
}

impl FileTunnelClient {
    pub fn new(
        config: Arc<AgentConfig>,
        file_manager: Arc<FileManager>,
        backend_connected: Arc<RwLock<bool>>,
    ) -> Self {
        let client = Client::builder()
            .pool_max_idle_per_host(POLL_CONCURRENCY + 2)
            .timeout(Duration::from_secs(90))
            .connect_timeout(Duration::from_secs(10))
            .build()
            .expect("Failed to create HTTP client");

        // Derive HTTP base URL from the WebSocket backend_url
        let base_url = crate::command_utils::ws_url_to_http_base(&config.server.backend_url);

        // Semaphore to limit concurrent file operations
        let request_semaphore = Arc::new(Semaphore::new(MAX_CONCURRENT_REQUESTS));

        Self {
            config,
            file_manager,
            backend_connected,
            client,
            base_url,
            request_semaphore,
            error_sink: std::sync::RwLock::new(None),
        }
    }

    /// Install the error reporting sink (called once by main.rs after the
    /// WebSocketHandler exists) so fatal tunnel failures reach the panel's
    /// System Errors page.
    pub fn set_error_sink(&self, sink: crate::error_reporter::ErrorSink) {
        *self.error_sink.write().unwrap() = Some(sink);
    }

    fn report_tunnel_error(
        &self,
        level: crate::error_reporter::ErrorLevel,
        component: &str,
        message: String,
    ) {
        if let Some(sink) = self.error_sink.read().unwrap().as_ref() {
            sink(level, component.to_string(), message, None);
        }
    }

    /// Main run loop - spawns POLL_CONCURRENCY concurrent poll workers.
    pub async fn run(&self) {
        if self.config.server.api_key.trim().is_empty() {
            error!("File tunnel disabled: server.api_key is required");
            self.report_tunnel_error(
                crate::error_reporter::ErrorLevel::Critical,
                "agent:file_tunnel",
                "File tunnel disabled: server.api_key is required — HTTP file operations on this node are unavailable".to_string(),
            );
            return;
        }

        info!(
            "File tunnel starting with {} concurrent pollers, max {} concurrent operations",
            POLL_CONCURRENCY, MAX_CONCURRENT_REQUESTS
        );

        let mut handles = Vec::new();
        let (request_queue, mut pending) =
            tokio::sync::mpsc::channel::<TunnelRequest>(MAX_QUEUED_REQUESTS);
        let client = self.client.clone();
        let base_url = self.base_url.clone();
        let node_id = self.config.server.node_id.clone();
        let api_key = self.config.server.api_key.clone();
        let file_manager = self.file_manager.clone();
        let semaphore = self.request_semaphore.clone();
        handles.push(tokio::spawn(async move {
            while let Some(request) = pending.recv().await {
                let permit = match semaphore.clone().acquire_owned().await {
                    Ok(permit) => permit,
                    Err(error) => {
                        error!("File tunnel semaphore closed: {}", error);
                        return;
                    }
                };
                let client = client.clone();
                let base_url = base_url.clone();
                let node_id = node_id.clone();
                let api_key = api_key.clone();
                let fm = file_manager.clone();
                tokio::spawn(async move {
                    let _permit = permit;
                    process_request(client, base_url, node_id, api_key, fm, request).await;
                });
            }
        }));
        for i in 0..POLL_CONCURRENCY {
            let client = self.client.clone();
            let base_url = self.base_url.clone();
            let node_id = self.config.server.node_id.clone();
            let api_key = self.config.server.api_key.clone();
            let backend_connected = self.backend_connected.clone();
            let request_queue = request_queue.clone();

            handles.push(tokio::spawn(async move {
                poll_worker(
                    i,
                    client,
                    base_url,
                    node_id,
                    api_key,
                    backend_connected,
                    request_queue,
                )
                .await;
            }));
        }

        // Wait for all workers (they run forever)
        for handle in handles {
            if let Err(e) = handle.await {
                error!("Poll worker exited: {}", e);
                self.report_tunnel_error(
                    crate::error_reporter::ErrorLevel::Error,
                    "agent:file_tunnel",
                    format!(
                        "File tunnel poll worker exited: {} — file operations may be degraded",
                        e
                    ),
                );
            }
        }
    }
}

#[allow(clippy::too_many_arguments)]
async fn poll_worker(
    worker_id: usize,
    client: Client,
    base_url: String,
    node_id: String,
    api_key: String,
    backend_connected: Arc<RwLock<bool>>,
    request_queue: tokio::sync::mpsc::Sender<TunnelRequest>,
) {
    let poll_url = format!("{}/api/internal/file-tunnel/poll", base_url);
    let mut retry_delay = RETRY_DELAY;

    loop {
        if !*backend_connected.read().await {
            tokio::time::sleep(Duration::from_secs(5)).await;
            continue;
        }

        match client
            .get(&poll_url)
            .header("X-Node-Id", &node_id)
            .header("X-Node-Api-Key", &api_key)
            .timeout(Duration::from_secs(35))
            .send()
            .await
        {
            Ok(resp) => {
                retry_delay = RETRY_DELAY; // Reset on success

                if !resp.status().is_success() {
                    let status = resp.status();
                    let body = resp.text().await.unwrap_or_default();
                    warn!(worker_id, "Poll returned {}: {}", status, body);
                    tokio::time::sleep(retry_delay).await;
                    continue;
                }

                match resp.json::<PollResponse>().await {
                    Ok(poll) => {
                        for request in poll.requests {
                            // Keep long-polling responsive without creating one
                            // waiting task per request. Overload is an explicit
                            // operation error, not silent loss or unbounded RAM.
                            if let Err(error) = request_queue.try_send(request) {
                                let request = error.into_inner();
                                let ctx = TunnelCtx {
                                    client: &client,
                                    base_url: &base_url,
                                    node_id: &node_id,
                                    api_key: &api_key,
                                    request_id: &request.request_id,
                                };
                                send_json_response(&ctx, false, None, Some(
                                    "Node file-operation queue is full or unavailable; retry after active transfers finish".to_string(),
                                )).await;
                            }
                        }
                    }
                    Err(e) => {
                        warn!(worker_id, "Failed to parse poll response: {}", e);
                        tokio::time::sleep(RETRY_DELAY).await;
                    }
                }
            }
            Err(e) => {
                if !e.is_timeout() {
                    warn!(worker_id, "Poll request failed: {:#}", e);
                    tokio::time::sleep(retry_delay).await;
                    retry_delay = (retry_delay * 2).min(MAX_RETRY_DELAY);
                }
                // Timeouts are expected (long-poll), just retry immediately
            }
        }
    }
}

async fn process_request(
    client: Client,
    base_url: String,
    node_id: String,
    api_key: String,
    file_manager: Arc<FileManager>,
    request: TunnelRequest,
) {
    // Reduced logging - don't log full path in debug
    info!(
        request_id = %request.request_id,
        operation = %request.operation,
        "Processing file tunnel request"
    );

    let ctx = TunnelCtx {
        client: &client,
        base_url: &base_url,
        node_id: &node_id,
        api_key: &api_key,
        request_id: &request.request_id,
    };

    match request.operation.as_str() {
        "list" => handle_list(&ctx, &file_manager, &request).await,
        "download" => handle_download(&ctx, &file_manager, &request).await,
        "upload" => handle_upload(&ctx, &file_manager, &request).await,
        "write" => handle_write(&ctx, &file_manager, &request).await,
        "create" => handle_create(&ctx, &file_manager, &request).await,
        "delete" => handle_delete(&ctx, &file_manager, &request).await,
        "rename" => handle_rename(&ctx, &file_manager, &request).await,
        "copy" => handle_copy(&ctx, &file_manager, &request).await,
        "permissions" => handle_permissions(&ctx, &file_manager, &request).await,
        "compress" => handle_compress(&ctx, &file_manager, &request).await,
        "decompress" => handle_decompress(&ctx, &file_manager, &request).await,
        "archive-contents" => handle_archive_contents(&ctx, &file_manager, &request).await,
        "install-url" => handle_install_url(&ctx, &file_manager, &request).await,
        _ => {
            send_json_response(
                &ctx,
                false,
                None,
                Some(format!("Unknown operation: {}", request.operation)),
            )
            .await;
        }
    }
}

// --- Operation Handlers ---

async fn handle_list(ctx: &TunnelCtx<'_>, fm: &FileManager, req: &TunnelRequest) {
    match fm.list_dir(&req.server_uuid, &req.path).await {
        Ok(entries) => {
            // Convert to format expected by frontend
            let files: Vec<Value> = entries
                .into_iter()
                .map(|e| {
                    json!({
                        "name": e.name,
                        "size": e.size,
                        "isDirectory": e.is_dir,
                        "type": if e.is_dir { "directory" } else { "file" },
                        "modified": format_timestamp(e.modified),
                        "mode": e.mode & 0o7777,
                    })
                })
                .collect();
            send_json_response(ctx, true, Some(json!(files)), None).await;
        }
        Err(e) => {
            send_json_response(ctx, false, None, Some(e.to_string())).await;
        }
    }
}

#[cfg(target_os = "linux")]
const RESOLVE_NO_MAGICLINKS: u64 = 1 << 1;
#[cfg(target_os = "linux")]
const RESOLVE_BENEATH: u64 = 1 << 3;

/// `struct open_how` from `linux/openat2.h`. Defined locally because
/// `libc::open_how` is `#[non_exhaustive]` and cannot be constructed here.
#[cfg(target_os = "linux")]
#[repr(C)]
struct OpenHow {
    flags: u64,
    mode: u64,
    resolve: u64,
}

/// Open a download through a descriptor pinned to the canonical server jail.
///
/// `resolved` has already been validated by `FileManager::resolve_path`. We
/// re-derive its path relative to a canonicalized jail and let `openat2(2)`
/// confine the actual open: a container that swaps a parent directory for an
/// escaping symlink after validation fails with `EXDEV` instead of redirecting
/// the agent's read outside the jail. `O_NOFOLLOW` rejects a final-component
/// symlink, and `O_CLOEXEC` keeps the descriptor out of child processes.
///
/// Kernels and seccomp policies that reject openat2 with `ENOSYS`/`EINVAL`
/// fall back to an `openat(2)` walk from the same pinned jail descriptor. Every
/// component is opened with `O_NOFOLLOW`, so that fallback is also race-safe.
/// All other errors fail closed; there is no pathname-based reopen.
#[cfg(target_os = "linux")]
fn open_download_file(
    jail: &std::path::Path,
    resolved: &std::path::Path,
) -> std::io::Result<std::fs::File> {
    use std::os::fd::AsRawFd;
    use std::os::unix::ffi::OsStrExt;
    use std::os::unix::fs::OpenOptionsExt;

    let jail = jail.canonicalize()?;
    let relative = resolved.strip_prefix(&jail).map_err(|_| {
        std::io::Error::new(
            std::io::ErrorKind::PermissionDenied,
            "Download path escapes the server jail",
        )
    })?;
    if relative.as_os_str().is_empty()
        || relative
            .components()
            .any(|component| !matches!(component, std::path::Component::Normal(_)))
    {
        return Err(std::io::Error::new(
            std::io::ErrorKind::PermissionDenied,
            "Download path is not a regular jail-relative path",
        ));
    }
    let relative_c = std::ffi::CString::new(relative.as_os_str().as_bytes()).map_err(|_| {
        std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "Download path contains NUL",
        )
    })?;

    // Pin the canonical jail first; all subsequent resolution is relative to
    // this descriptor, not a path that can be swapped by the container.
    let jail_dir = std::fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC)
        .open(&jail)?;

    let how = OpenHow {
        flags: (libc::O_RDONLY | libc::O_NOFOLLOW | libc::O_CLOEXEC) as u64,
        mode: 0,
        resolve: RESOLVE_BENEATH | RESOLVE_NO_MAGICLINKS,
    };
    // SAFETY: `relative_c` is a live NUL-terminated string, `jail_dir` is a
    // live directory descriptor, and the kernel only reads
    // `size_of::<OpenHow>()` bytes from `how` for the duration of the syscall.
    let fd = unsafe {
        libc::syscall(
            libc::SYS_openat2,
            jail_dir.as_raw_fd(),
            relative_c.as_ptr(),
            &how as *const OpenHow,
            std::mem::size_of::<OpenHow>(),
        )
    };
    if fd >= 0 {
        // SAFETY: a successful openat2 returns a new descriptor owned by us.
        return Ok(unsafe { std::os::fd::FromRawFd::from_raw_fd(fd as std::os::fd::RawFd) });
    }

    let error = std::io::Error::last_os_error();
    if matches!(
        error.raw_os_error(),
        Some(libc::ENOSYS) | Some(libc::EINVAL)
    ) {
        return open_download_file_at_walk(&jail_dir, relative);
    }
    Err(error)
}

/// Race-safe fallback for systems where `openat2(2)` is unavailable.
///
/// Walk one component at a time from the already-pinned jail descriptor. The
/// directory fd remains authoritative even if the tenant renames or replaces
/// the path that led to it, and `O_NOFOLLOW` rejects a symlink at any step.
#[cfg(target_os = "linux")]
fn open_download_file_at_walk(
    jail_dir: &std::fs::File,
    relative: &std::path::Path,
) -> std::io::Result<std::fs::File> {
    use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
    use std::os::unix::ffi::OsStrExt;

    let mut dir = OwnedFd::from(jail_dir.try_clone()?);
    let mut components = relative.components().peekable();
    while let Some(component) = components.next() {
        let std::path::Component::Normal(name) = component else {
            return Err(std::io::Error::new(
                std::io::ErrorKind::PermissionDenied,
                "Download path is not a regular jail-relative path",
            ));
        };
        let name = std::ffi::CString::new(name.as_bytes()).map_err(|_| {
            std::io::Error::new(
                std::io::ErrorKind::InvalidInput,
                "Download path contains NUL",
            )
        })?;
        let is_final = components.peek().is_none();
        let flags = if is_final {
            libc::O_RDONLY | libc::O_NOFOLLOW | libc::O_CLOEXEC
        } else {
            libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC
        };
        // SAFETY: `dir` is a live directory descriptor and `name` is a live
        // NUL-terminated single path component.
        let fd = unsafe { libc::openat(dir.as_raw_fd(), name.as_ptr(), flags) };
        if fd < 0 {
            return Err(std::io::Error::last_os_error());
        }
        if is_final {
            // SAFETY: a successful openat returns a new descriptor owned by us.
            return Ok(unsafe { std::fs::File::from_raw_fd(fd) });
        }
        // SAFETY: a successful openat returns a new directory descriptor.
        dir = unsafe { OwnedFd::from_raw_fd(fd) };
    }

    Err(std::io::Error::new(
        std::io::ErrorKind::PermissionDenied,
        "Download path is empty",
    ))
}

#[cfg(not(target_os = "linux"))]
fn open_download_file(
    _jail: &std::path::Path,
    _resolved: &std::path::Path,
) -> std::io::Result<std::fs::File> {
    Err(std::io::Error::new(
        std::io::ErrorKind::Unsupported,
        "Jail-confined downloads require Linux openat2",
    ))
}

async fn handle_download(ctx: &TunnelCtx<'_>, fm: &FileManager, req: &TunnelRequest) {
    // Stream fixed-size chunks from a descriptor confined to the server jail.
    // Snapshot length preserves the panel limit even if a game keeps appending
    // to the file.
    let file_result = async {
        let path = fm.resolve_path_async(&req.server_uuid, &req.path).await?;
        let jail = fm.jail_base(&req.server_uuid)?;
        let (file, len) = tokio::task::spawn_blocking(move || {
            let file = open_download_file(&jail, &path)?;
            let len = file.metadata()?.len();
            Ok::<_, std::io::Error>((file, len))
        })
        .await
        .map_err(|e| crate::AgentError::InternalError(format!("Download open task: {}", e)))??;
        if len > fm.max_file_size() {
            return Err(crate::AgentError::InvalidRequest(format!(
                "File exceeds maximum size of {} bytes",
                fm.max_file_size()
            )));
        }
        Ok::<_, crate::AgentError>((tokio::fs::File::from_std(file), len))
    }
    .await;
    match file_result {
        Ok((file, len)) => {
            let stream =
                futures::stream::try_unfold((file, len), |(mut file, remaining)| async move {
                    use tokio::io::AsyncReadExt;
                    if remaining == 0 {
                        return Ok::<_, std::io::Error>(None);
                    }
                    let mut chunk = vec![0; remaining.min(64 * 1024) as usize];
                    let n = file.read(&mut chunk).await?;
                    if n == 0 {
                        return Err(std::io::Error::new(
                            std::io::ErrorKind::UnexpectedEof,
                            "Download source truncated during transfer",
                        ));
                    }
                    chunk.truncate(n);
                    Ok(Some((chunk, (file, remaining - n as u64))))
                });
            send_stream_response(ctx, true, None, reqwest::Body::wrap_stream(stream)).await;
        }
        Err(e) => {
            send_stream_response(
                ctx,
                false,
                Some(e.to_string()),
                reqwest::Body::from(Vec::<u8>::new()),
            )
            .await;
        }
    }
}

/// Explicit permission mode requested by the panel for a write/create/upload,
/// if any. When absent the agent preserves the destination's mode (or uses a
/// readable default) — see `file_manager::resolve_written_file_mode`.
fn requested_mode(req: &TunnelRequest) -> Option<u32> {
    req.data
        .as_ref()
        .and_then(|d| d.get("mode"))
        .and_then(|v| v.as_u64())
        .map(|m| m as u32)
}

async fn handle_upload(ctx: &TunnelCtx<'_>, fm: &FileManager, req: &TunnelRequest) {
    let req_mode = requested_mode(req);
    // Fetch upload data from backend and stream directly to file
    let upload_url = format!(
        "{}/api/internal/file-tunnel/upload/{}",
        ctx.base_url, req.request_id
    );
    match ctx
        .client
        .get(&upload_url)
        .header("X-Node-Id", ctx.node_id)
        .header("X-Node-Api-Key", ctx.api_key)
        .timeout(Duration::from_secs(8 * 60 * 60))
        .send()
        .await
    {
        Ok(resp) if resp.status().is_success() => {
            // SECURITY: stream into an unpredictable, exclusively-created
            // temp file in the target directory instead of a container-writable
            // "<target>.tmp" — a planted `<target>.tmp` symlink would turn the
            // root upload stream into an arbitrary host write. rename(2) then
            // replaces (rather than follows) any symlink at the destination.
            // The TempFile must stay alive until after the rename: its Drop
            // guard deletes the file if the write is abandoned early.
            let mut temp = match fm
                .write_stream_to_exclusive_temp(&req.server_uuid, &req.path, resp)
                .await
            {
                Ok(t) => t,
                Err(e) => {
                    send_json_response(ctx, false, None, Some(e.to_string())).await;
                    return;
                }
            };
            // The destination was resolved (and its parents created) by the
            // write above; re-resolve so a concurrent plant is re-checked, then
            // renameat(2) the temp onto it inside the pinned directory.
            match fm.resolve_path_async(&req.server_uuid, &req.path).await {
                Ok(dest) => {
                    // The upload temp is 0600 and rename(2) carries that mode
                    // onto the destination, so capture what to apply first:
                    // the replaced file's mode, else a readable default.
                    let dest_mode = crate::file_manager::resolve_written_file_mode(
                        crate::file_manager::existing_file_mode(&dest).await,
                        req_mode,
                    );
                    match temp.persist().await {
                        Ok(()) => {
                            drop(temp);
                            crate::file_manager::apply_file_mode(&dest, dest_mode).await;
                            crate::ownership::ensure_container_owned(fm.data_dir(), &dest).await;
                            send_json_response(ctx, true, None, None).await;
                        }
                        Err(e) => {
                            drop(temp);
                            send_json_response(ctx, false, None, Some(e.to_string())).await;
                        }
                    }
                }
                Err(e) => {
                    drop(temp);
                    send_json_response(ctx, false, None, Some(e.to_string())).await;
                }
            }
        }
        Ok(resp) => {
            send_json_response(
                ctx,
                false,
                None,
                Some(format!("Failed to fetch upload: {}", resp.status())),
            )
            .await;
        }
        Err(e) => {
            send_json_response(ctx, false, None, Some(format!("Upload fetch error: {}", e))).await;
        }
    }
}

async fn handle_write(ctx: &TunnelCtx<'_>, fm: &FileManager, req: &TunnelRequest) {
    let content = req
        .data
        .as_ref()
        .and_then(|d| d.get("content"))
        .and_then(|v| v.as_str())
        .unwrap_or("");

    match fm.write_file(&req.server_uuid, &req.path, content).await {
        Ok(()) => {
            if let Some(mode) = requested_mode(req) {
                // set_permissions strips setuid/setgid/sticky and logs failures.
                if let Err(e) = fm.set_permissions(&req.server_uuid, &req.path, mode).await {
                    warn!(
                        "Failed to apply requested mode {:o} to {}: {}",
                        mode, req.path, e
                    );
                }
            }
            send_json_response(ctx, true, None, None).await;
        }
        Err(e) => {
            send_json_response(ctx, false, None, Some(e.to_string())).await;
        }
    }
}

async fn handle_create(ctx: &TunnelCtx<'_>, fm: &FileManager, req: &TunnelRequest) {
    let is_directory = req
        .data
        .as_ref()
        .and_then(|d| d.get("isDirectory"))
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let content = req
        .data
        .as_ref()
        .and_then(|d| d.get("content"))
        .and_then(|v| v.as_str())
        .unwrap_or("");

    match fm
        .create_entry(&req.server_uuid, &req.path, is_directory, content)
        .await
    {
        Ok(()) => {
            if let Some(mode) = requested_mode(req)
                && let Err(e) = fm.set_permissions(&req.server_uuid, &req.path, mode).await
            {
                warn!(
                    "Failed to apply requested mode {:o} to {}: {}",
                    mode, req.path, e
                );
            }
            send_json_response(ctx, true, None, None).await;
        }
        Err(e) => {
            send_json_response(ctx, false, None, Some(e.to_string())).await;
        }
    }
}

async fn handle_delete(ctx: &TunnelCtx<'_>, fm: &FileManager, req: &TunnelRequest) {
    match fm.delete_file(&req.server_uuid, &req.path).await {
        Ok(()) => {
            send_json_response(ctx, true, None, None).await;
        }
        Err(e) => {
            send_json_response(ctx, false, None, Some(e.to_string())).await;
        }
    }
}

async fn handle_rename(ctx: &TunnelCtx<'_>, fm: &FileManager, req: &TunnelRequest) {
    let to = match req
        .data
        .as_ref()
        .and_then(|d| d.get("to"))
        .and_then(|v| v.as_str())
    {
        Some(to) => to,
        None => {
            send_json_response(ctx, false, None, Some("Missing 'to' path".to_string())).await;
            return;
        }
    };

    match fm
        .rename_file_noreplace(&req.server_uuid, &req.path, to)
        .await
    {
        Ok(()) => {
            send_json_response(ctx, true, None, None).await;
        }
        Err(e) => {
            send_json_response(ctx, false, None, Some(e.to_string())).await;
        }
    }
}

async fn handle_copy(ctx: &TunnelCtx<'_>, fm: &FileManager, req: &TunnelRequest) {
    let to = match req
        .data
        .as_ref()
        .and_then(|d| d.get("to"))
        .and_then(|v| v.as_str())
    {
        Some(to) => to,
        None => {
            send_json_response(ctx, false, None, Some("Missing 'to' path".to_string())).await;
            return;
        }
    };

    match fm.copy_path(&req.server_uuid, &req.path, to).await {
        Ok(()) => {
            send_json_response(ctx, true, None, None).await;
        }
        Err(e) => {
            send_json_response(ctx, false, None, Some(e.to_string())).await;
        }
    }
}

async fn handle_permissions(ctx: &TunnelCtx<'_>, fm: &FileManager, req: &TunnelRequest) {
    let mode = match req
        .data
        .as_ref()
        .and_then(|d| d.get("mode"))
        .and_then(|v| v.as_u64())
    {
        Some(m) => m as u32,
        None => {
            send_json_response(ctx, false, None, Some("Missing mode".to_string())).await;
            return;
        }
    };

    match fm.set_permissions(&req.server_uuid, &req.path, mode).await {
        Ok(()) => {
            send_json_response(ctx, true, None, None).await;
        }
        Err(e) => {
            send_json_response(ctx, false, None, Some(e.to_string())).await;
        }
    }
}

async fn handle_compress(ctx: &TunnelCtx<'_>, fm: &FileManager, req: &TunnelRequest) {
    let paths: Vec<String> = req
        .data
        .as_ref()
        .and_then(|d| d.get("paths"))
        .and_then(|v| serde_json::from_value(v.clone()).ok())
        .unwrap_or_default();

    if paths.is_empty() {
        send_json_response(ctx, false, None, Some("Missing paths".to_string())).await;
        return;
    }

    match fm.compress_files(&req.server_uuid, &req.path, &paths).await {
        Ok(()) => {
            send_json_response(ctx, true, None, None).await;
        }
        Err(e) => {
            send_json_response(ctx, false, None, Some(e.to_string())).await;
        }
    }
}

async fn handle_decompress(ctx: &TunnelCtx<'_>, fm: &FileManager, req: &TunnelRequest) {
    let target = match req
        .data
        .as_ref()
        .and_then(|d| d.get("targetPath"))
        .and_then(|v| v.as_str())
    {
        Some(t) => t,
        None => {
            send_json_response(ctx, false, None, Some("Missing targetPath".to_string())).await;
            return;
        }
    };

    match fm.decompress_to(&req.server_uuid, &req.path, target).await {
        Ok(()) => {
            send_json_response(ctx, true, None, None).await;
        }
        Err(e) => {
            send_json_response(ctx, false, None, Some(e.to_string())).await;
        }
    }
}

async fn handle_archive_contents(ctx: &TunnelCtx<'_>, fm: &FileManager, req: &TunnelRequest) {
    match fm.list_archive_contents(&req.server_uuid, &req.path).await {
        Ok(entries) => {
            let data: Vec<Value> = entries
                .into_iter()
                .map(|e| {
                    json!({
                        "name": e.name,
                        "size": e.size,
                        "isDirectory": e.is_dir,
                        "modified": e.modified,
                    })
                })
                .collect();
            send_json_response(ctx, true, Some(json!(data)), None).await;
        }
        Err(e) => {
            send_json_response(ctx, false, None, Some(e.to_string())).await;
        }
    }
}

async fn handle_install_url(ctx: &TunnelCtx<'_>, fm: &FileManager, req: &TunnelRequest) {
    let url = match req
        .data
        .as_ref()
        .and_then(|d| d.get("url"))
        .and_then(|v| v.as_str())
    {
        Some(u) => u,
        None => {
            send_json_response(ctx, false, None, Some("Missing 'url' in data".to_string())).await;
            return;
        }
    };

    let mut current_url = match Url::parse(url) {
        Ok(u) => u,
        Err(e) => {
            send_json_response(
                ctx,
                false,
                None,
                Some(format!("Invalid URL '{}': {}", url, e)),
            )
            .await;
            return;
        }
    };

    // Resolve and ensure parent directory exists
    let target_path = match fm
        .resolve_and_ensure_parent(&req.server_uuid, &req.path)
        .await
    {
        Ok(p) => p,
        Err(e) => {
            send_json_response(ctx, false, None, Some(e.to_string())).await;
            return;
        }
    };

    // Download from the external URL with SSRF protections and a hard size cap.
    let dl_client = match reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(std::time::Duration::from_secs(300))
        .build()
    {
        Ok(c) => c,
        Err(e) => {
            send_json_response(
                ctx,
                false,
                None,
                Some(format!("Failed to build download client: {}", e)),
            )
            .await;
            return;
        }
    };

    for _ in 0..=MAX_INSTALL_URL_REDIRECTS {
        if let Err(err) = net_utils::validate_install_url(&current_url).await {
            send_json_response(ctx, false, None, Some(err)).await;
            return;
        }

        let response = match dl_client.get(current_url.clone()).send().await {
            Ok(r) => r,
            Err(e) => {
                send_json_response(ctx, false, None, Some(format!("Download failed: {}", e))).await;
                return;
            }
        };

        if response.status().is_redirection() {
            let location = response
                .headers()
                .get(LOCATION)
                .and_then(|v| v.to_str().ok())
                .ok_or_else(|| "Redirect response missing Location header".to_string());
            let location = match location {
                Ok(v) => v,
                Err(e) => {
                    send_json_response(ctx, false, None, Some(e)).await;
                    return;
                }
            };
            let next_url = match current_url.join(location) {
                Ok(u) => u,
                Err(e) => {
                    send_json_response(
                        ctx,
                        false,
                        None,
                        Some(format!("Invalid redirect URL '{}': {}", location, e)),
                    )
                    .await;
                    return;
                }
            };
            current_url = next_url;
            continue;
        }

        if !response.status().is_success() {
            send_json_response(
                ctx,
                false,
                None,
                Some(format!("Download returned HTTP {}", response.status())),
            )
            .await;
            return;
        }

        let max_bytes = fm.max_file_size();
        if let Some(len) = response.content_length()
            && len > max_bytes
        {
            send_json_response(
                ctx,
                false,
                None,
                Some(format!(
                    "Download too large: {} bytes (max {} bytes)",
                    len, max_bytes
                )),
            )
            .await;
            return;
        }

        // Stream into an unpredictable O_EXCL temp (never File::create on a
        // container-plantable name), then renameat(2) it onto the target within
        // the same pinned directory: rename replaces a destination symlink
        // instead of following it, and no component can be swapped in between.
        //
        // The TempFile must be *held* until persist(): its Drop guard unlinks
        // the temp file, so dropping it first made the rename fail with ENOENT
        // and broke every install-from-URL download.
        let mut temp = match fm.secure_temp_for(&req.server_uuid, &target_path).await {
            Ok(t) => t,
            Err(e) => {
                send_json_response(ctx, false, None, Some(format!("Write failed: {}", e))).await;
                return;
            }
        };
        let dest = target_path.clone();

        let mut written: u64 = 0;
        // Temp is 0600 and rename(2) carries that mode onto `dest`; capture
        // what to apply now that the destination is resolved.
        let dest_mode = crate::file_manager::resolve_written_file_mode(
            crate::file_manager::existing_file_mode(&dest).await,
            None,
        );
        let mut stream = response.bytes_stream();
        while let Some(chunk) = stream.next().await {
            let chunk = match chunk {
                Ok(c) => c,
                Err(e) => {
                    send_json_response(
                        ctx,
                        false,
                        None,
                        Some(format!("Download read failed: {}", e)),
                    )
                    .await;
                    return;
                }
            };

            written = written.saturating_add(chunk.len() as u64);
            if written > max_bytes {
                send_json_response(
                    ctx,
                    false,
                    None,
                    Some(format!(
                        "Download too large: exceeded max {} bytes",
                        max_bytes
                    )),
                )
                .await;
                return;
            }

            if let Err(e) = temp.write_all(&chunk).await {
                send_json_response(ctx, false, None, Some(format!("Write failed: {}", e))).await;
                return;
            }
        }

        if let Err(e) = temp.sync_all().await {
            send_json_response(ctx, false, None, Some(format!("Write failed: {}", e))).await;
            return;
        }
        if let Err(e) = temp.persist().await {
            send_json_response(ctx, false, None, Some(format!("Write failed: {}", e))).await;
            return;
        }
        drop(temp);

        crate::file_manager::apply_file_mode(&dest, dest_mode).await;

        // Hand the downloaded file (and created parents) to the container user (#237).
        crate::ownership::ensure_container_owned(fm.data_dir(), &dest).await;

        send_json_response(ctx, true, None, None).await;
        return;
    }

    send_json_response(ctx, false, None, Some("Too many redirects".to_string())).await;
}

// --- Response Helpers ---

struct TunnelCtx<'a> {
    client: &'a Client,
    base_url: &'a str,
    node_id: &'a str,
    api_key: &'a str,
    request_id: &'a str,
}

async fn send_json_response(
    ctx: &TunnelCtx<'_>,
    success: bool,
    data: Option<Value>,
    error: Option<String>,
) {
    let url = format!(
        "{}/api/internal/file-tunnel/response/{}",
        ctx.base_url, ctx.request_id
    );
    let response = TunnelResponse {
        request_id: ctx.request_id.to_string(),
        success,
        data,
        error,
        content_type: None,
    };

    if let Err(e) = ctx
        .client
        .post(&url)
        .header("X-Node-Id", ctx.node_id)
        .header("X-Node-Api-Key", ctx.api_key)
        .json(&response)
        .send()
        .await
    {
        error!(
            request_id = ctx.request_id,
            "Failed to send JSON response: {}", e
        );
    }
}

async fn send_stream_response(
    ctx: &TunnelCtx<'_>,
    success: bool,
    error: Option<String>,
    body: reqwest::Body,
) {
    let url = format!(
        "{}/api/internal/file-tunnel/response/{}/stream",
        ctx.base_url, ctx.request_id
    );

    let mut req = ctx
        .client
        .post(&url)
        .header("X-Node-Id", ctx.node_id)
        .header("X-Node-Api-Key", ctx.api_key)
        .header("X-Tunnel-Success", if success { "true" } else { "false" })
        .header("Content-Type", "application/octet-stream");

    if let Some(ref err) = error {
        req = req.header("X-Tunnel-Error", err.as_str());
    }

    if let Err(e) = req.body(body).send().await {
        error!(
            request_id = ctx.request_id,
            "Failed to send stream response: {}", e
        );
    }
}

fn format_timestamp(secs: u64) -> String {
    if secs == 0 {
        return String::new();
    }
    // Convert unix timestamp to ISO 8601
    i64::try_from(secs)
        .ok()
        .and_then(crate::clock::from_unix_timestamp)
        .map(crate::clock::format_rfc3339)
        .unwrap_or_default()
}

#[cfg(all(test, target_os = "linux"))]
mod tests {
    use std::io::Read;

    use super::open_download_file;

    #[test]
    fn open_download_file_opens_regular_file() {
        let jail = tempfile::tempdir().expect("temp jail");
        let jail_path = jail.path().canonicalize().expect("canonical jail");
        let file_path = jail_path.join("server.properties");
        std::fs::write(&file_path, b"motd=hello").expect("write fixture");

        let mut file = open_download_file(&jail_path, &file_path).expect("ordinary file opens");
        let mut contents = String::new();
        file.read_to_string(&mut contents).expect("read fixture");
        assert_eq!(contents, "motd=hello");
    }

    #[test]
    fn open_download_file_rejects_parent_swapped_to_outside_symlink() {
        use std::os::unix::fs::symlink;

        let root = tempfile::tempdir().expect("temp root");
        let jail_path = root.path().join("jail");
        let outside = root.path().join("outside");
        std::fs::create_dir(&jail_path).expect("jail dir");
        std::fs::create_dir(&outside).expect("outside dir");
        let jail_path = jail_path.canonicalize().expect("canonical jail");

        // Resolution has already produced this path while `world` is a real
        // directory. The tenant then swaps that parent for a symlink.
        let resolved = jail_path.join("world").join("secret.txt");
        std::fs::create_dir(jail_path.join("world")).expect("world dir");
        std::fs::write(&resolved, b"inside").expect("inside fixture");
        std::fs::write(outside.join("secret.txt"), b"outside").expect("outside fixture");

        std::fs::remove_file(&resolved).expect("remove resolved file");
        std::fs::remove_dir(jail_path.join("world")).expect("remove resolved parent");
        symlink(&outside, jail_path.join("world")).expect("plant parent symlink");

        let err = open_download_file(&jail_path, &resolved)
            .expect_err("an escaping parent symlink must not be followed");
        assert_ne!(
            err.raw_os_error(),
            Some(libc::ENOENT),
            "the open must fail closed rather than fall back to a pathname open"
        );
    }

    #[test]
    fn open_download_file_rejects_final_component_symlink() {
        use std::os::unix::fs::symlink;

        let jail = tempfile::tempdir().expect("temp jail");
        let jail_path = jail.path().canonicalize().expect("canonical jail");
        let target = jail_path.join("target.txt");
        let link = jail_path.join("link.txt");
        std::fs::write(&target, b"target").expect("target fixture");
        symlink(&target, &link).expect("final symlink");

        let err = open_download_file(&jail_path, &link)
            .expect_err("a final-component symlink must not be followed");
        assert_eq!(err.raw_os_error(), Some(libc::ELOOP));
    }
}
